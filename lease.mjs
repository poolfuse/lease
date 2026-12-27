import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, realpathSync } from 'node:fs';
import { isIPv4, isIPv6 } from 'node:net';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_API_URL = 'https://api.poolfuse.com';
const LEASE_ID_PATTERN = /^l[a-f0-9]{31}$/;
const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?$/i;
const MAX_USD_PATTERN = /^\d{1,10}(?:\.\d{1,18})?$/;
const SSH_USER_PATTERN = /^[a-z_][a-z0-9_-]{0,31}\$?$/;
const MAX_CAPTURE_BYTES = 10 * 1024 * 1024;
const CLEANUP_DELETE_TIMEOUT_MS = 45_000;
const CLEANUP_WAIT_TIMEOUT_MS = 60_000;
const CREATE_TIMEOUT_MS = 120_000;

const ALLOWED_ENV_NAMES = new Set([
  'PATH',
  'HOME',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'XDG_CONFIG_HOME',
  'TMPDIR',
  'TEMP',
  'TMP',
  'SSH_AUTH_SOCK',
  'NODE_EXTRA_CA_CERTS',
  'HTTPS_PROXY',
  'HTTP_PROXY',
  'NO_PROXY',
  'CI',
  'SYSTEMROOT',
  'COMSPEC',
  'PATHEXT',
]);

const BLOCKED_ENV_NAMES = new Set(['GITHUB_TOKEN']);

const ALREADY_GONE_CODES = new Set([
  'lease_not_found',
  'resource_not_found',
  'already_deleted',
  'lease_already_deleted',
  'already_terminated',
]);

const TERMINAL_GONE_STATES = new Set(['deleted', 'terminated', 'failed']);

const RETRYABLE_DELETE_CODES = new Set([
  'request_ambiguous',
  'request_in_progress',
  'network_error',
  'timeout',
  'request_timeout',
  'wait_timeout',
  'service_unavailable',
  'upstream_error',
  'bad_gateway',
  'gateway_timeout',
  'rate_limited',
  'rate_limit_exceeded',
  'econnreset',
  'etimedout',
  'fetch_failed',
]);

const DEFAULT_DELETE_RETRY_DELAYS_MS = [1_000, 2_000];

function escapeCommandData(value) {
  return value.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
}

function createMasker(stream = process.stdout) {
  const masked = new Set();
  return function mask(value) {
    if (typeof value !== 'string' || !value) return;
    for (const line of value.split(/\r?\n/)) {
      if (!line || masked.has(line)) continue;
      masked.add(line);
      stream.write(`::add-mask::${escapeCommandData(line)}\n`);
    }
  };
}

function getInput(env, name, { trim = true } = {}) {
  const raw = env[`INPUT_${name.toUpperCase()}`];
  if (typeof raw !== 'string') return '';
  return trim ? raw.trim() : raw;
}

function resolveAlias(primary, primaryName, alias, aliasName) {
  if (primary && alias && primary !== alias) {
    throw new Error(`Conflicting ${primaryName} and ${aliasName} inputs; provide only one.`);
  }
  return primary || alias;
}

function parseKeep(raw) {
  const normalized = (raw ?? '').trim().toLowerCase();
  if (!normalized || normalized === 'false') return false;
  if (normalized === 'true') return true;
  throw new Error("Input 'keep' must be 'true' or 'false'.");
}

function resolveApiUrl(raw) {
  const candidate = raw || DEFAULT_API_URL;
  if (/[\s\0]/.test(candidate)) throw new Error('Supply api-url as a valid origin URL.');
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error('Supply api-url as a valid origin URL.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('api-url must not contain embedded credentials.');
  }
  if ((parsed.pathname && parsed.pathname !== '/') || parsed.search || parsed.hash) {
    throw new Error('api-url must be an origin without path, query or fragment.');
  }
  const isLocalHttp = parsed.protocol === 'http:' && parsed.hostname === 'localhost';
  if (parsed.protocol !== 'https:' && !isLocalHttp) {
    throw new Error('api-url must use HTTPS (HTTP is allowed only on localhost).');
  }
  return parsed.origin;
}

export function buildCliEnv(sourceEnv, { apiKeyId, apiSecret, apiUrl }) {
  const childEnv = {};
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (typeof value !== 'string') continue;
    const upper = key.toUpperCase();
    if (BLOCKED_ENV_NAMES.has(upper)) continue;
    if (ALLOWED_ENV_NAMES.has(upper) || upper.startsWith('GITHUB_') || upper.startsWith('RUNNER_')) {
      childEnv[key] = value;
    }
  }
  childEnv.POOLFUSE_API_KEY_ID = apiKeyId;
  childEnv.POOLFUSE_API_SECRET = apiSecret;
  childEnv.POOLFUSE_API_URL = apiUrl;
  return childEnv;
}

export function resolveCliInvocation({
  bundle,
  version,
  execPath = process.execPath,
  platform = process.platform,
  env = process.env,
}) {
  if (bundle) {
    if (!isAbsolute(bundle) || !bundle.endsWith('.mjs')) {
      throw new Error('Supply an absolute cli-bundle path ending in .mjs.');
    }
    return { command: execPath, argsPrefix: [bundle] };
  }
  if (!VERSION_PATTERN.test(version ?? '')) {
    throw new Error('Supply an exact cli-version or poolfuse-version.');
  }
  const npxArgs = ['--yes', '--package', `poolfuse@${version}`, '--', 'poolfuse'];
  if (platform !== 'win32') {
    return { command: 'npx', argsPrefix: npxArgs };
  }
  const candidates = [join(dirname(execPath), 'node_modules', 'npm', 'bin', 'npx-cli.js')];
  const pathValue = env.PATH || env.Path || '';
  for (const dir of pathValue.split(delimiter)) {
    if (dir) candidates.push(join(dir, 'node_modules', 'npm', 'bin', 'npx-cli.js'));
  }
  const npxCli = candidates.find((candidate) => existsSync(candidate));
  if (!npxCli) {
    throw new Error(
      'Could not locate npx-cli.js on Windows. Install npm with Node.js or pass cli-bundle.',
    );
  }
  return { command: execPath, argsPrefix: [npxCli, ...npxArgs] };
}

function durationToMs(raw) {
  const match = /^(\d+)([smhd]?)$/i.exec((raw ?? '').trim());
  if (!match) return undefined;
  const amount = Number(match[1]);
  if (!Number.isSafeInteger(amount) || amount <= 0) return undefined;
  const unit = match[2].toLowerCase();
  const multiplier =
    unit === 'd' ? 86_400_000 : unit === 'h' ? 3_600_000 : unit === 'm' ? 60_000 : 1_000;
  return amount * multiplier;
}

function parseFallbacks(raw) {
  if (!raw) return [];
  const entries = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('-')) {
      throw new Error('Each fallback entry must be region=<r>,plan=<p>[,max-hourly-usd=<n>].');
    }
    entries.push(trimmed);
  }
  return entries;
}

function resolveCommonConfig(env, mask) {
  const apiKeyId = getInput(env, 'api-key-id');
  const apiSecretInput = getInput(env, 'api-secret', { trim: false });
  const apiKeySecretInput = getInput(env, 'api-key-secret', { trim: false });
  const password = getInput(env, 'password', { trim: false });

  // Mask every secret input before validating anything or starting a child process.
  mask(apiKeyId);
  mask(apiSecretInput);
  mask(apiKeySecretInput);
  mask(password);

  const apiSecret = resolveAlias(
    apiSecretInput.trim(),
    'api-secret',
    apiKeySecretInput.trim(),
    'api-key-secret',
  );
  const apiUrl = resolveApiUrl(getInput(env, 'api-url'));
  const bundle = getInput(env, 'cli-bundle');
  const cliVersion = getInput(env, 'cli-version');
  const poolfuseVersion = getInput(env, 'poolfuse-version');
  const version = poolfuseVersion || cliVersion;

  return {
    apiKeyId,
    apiSecret,
    apiUrl,
    bundle,
    version,
    password,
  };
}

function requireCredentials(config) {
  if (!config.apiKeyId || !config.apiSecret) {
    throw new Error('Supply both api-key-id and api-secret (or api-key-secret).');
  }
}

function appendKv(filePath, label, key, value) {
  if (!filePath) throw new Error(`${label} is not set.`);
  if (typeof value !== 'string' || /[\r\n]/.test(value)) {
    throw new Error(`Invalid ${key} value.`);
  }
  appendFileSync(filePath, `${key}=${value}\n`, 'utf8');
}

function formatSeconds(ms) {
  return `${(ms / 1000).toFixed(1)} s`;
}

function npmResolutionHint(result, version) {
  if (result.data || !/E404|ETARGET|notarget|404 Not Found/i.test(result.stderr ?? '')) {
    return '';
  }
  return `poolfuse ${version} is not published on npm; publish it or pass cli-bundle with a built poolfuse.mjs.`;
}

function redactText(value, secrets) {
  let text = value;
  for (const secret of secrets) {
    if (secret) text = text.split(secret).join('[REDACTED]');
  }
  return text;
}

function createCliRunner({ env, config, mask, signalState }) {
  const invocation = resolveCliInvocation({
    bundle: config.bundle,
    version: config.version,
    env,
  });
  const childEnv = buildCliEnv(env, {
    apiKeyId: config.apiKeyId,
    apiSecret: config.apiSecret,
    apiUrl: config.apiUrl,
  });

  return function runCli(args, { input, timeoutMs = CREATE_TIMEOUT_MS } = {}) {
    return new Promise((resolve) => {
      let settled = false;
      let timedOut = false;
      const stdoutChunks = [];
      const stderrChunks = [];
      let stdoutLen = 0;
      let stderrLen = 0;

      const finish = (result) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (signalState?.child === child) signalState.child = null;
        resolve(result);
      };

      const child = spawn(invocation.command, [...invocation.argsPrefix, ...args, '--json'], {
        env: childEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: false,
      });
      if (signalState) {
        signalState.child = child;
        if (signalState.interrupted && signalState.forwardSignals) {
          child.kill('SIGTERM');
        }
      }

      const timer = timeoutMs
        ? setTimeout(() => {
            timedOut = true;
            child.kill('SIGTERM');
            const killTimer = setTimeout(() => child.kill('SIGKILL'), 2_000);
            killTimer.unref?.();
          }, timeoutMs)
        : null;
      timer?.unref?.();

      child.stdout.on('data', (chunk) => {
        if (stdoutLen + chunk.length <= MAX_CAPTURE_BYTES) {
          stdoutChunks.push(chunk);
          stdoutLen += chunk.length;
        }
      });
      child.stderr.on('data', (chunk) => {
        if (stderrLen + chunk.length <= MAX_CAPTURE_BYTES) {
          stderrChunks.push(chunk);
          stderrLen += chunk.length;
        }
      });
      child.stdin.on('error', () => {});
      if (input !== undefined) child.stdin.end(input);
      else child.stdin.end();

      child.on('error', (error) => {
        finish({
          status: null,
          signal: null,
          stdout: '',
          stderr: Buffer.concat(stderrChunks).toString('utf8'),
          data: undefined,
          error,
        });
      });

      child.on('close', (status, signal) => {
        const stdout = Buffer.concat(stdoutChunks).toString('utf8');
        const stderr = Buffer.concat(stderrChunks).toString('utf8');
        let data;
        try {
          data = JSON.parse(stdout);
        } catch {
          data = undefined;
        }
        // Mask any unexpected password field returned by a CLI build before exposing it.
        const responseLease = data?.lease;
        if (typeof responseLease?.password === 'string') mask(responseLease.password);
        if (typeof responseLease?.rootPassword === 'string') mask(responseLease.rootPassword);
        if (typeof data?.password === 'string') mask(data.password);
        if (typeof data?.rootPassword === 'string') mask(data.rootPassword);

        finish({
          status,
          signal,
          stdout,
          stderr,
          data,
          error: timedOut ? new Error(`CLI command timed out after ${timeoutMs}ms`) : undefined,
        });
      });
    });
  };
}

function requireSuccess(result, operation, config) {
  if (result.error) {
    throw new Error(`${operation} could not start or finish the CLI: ${result.error.message}.`);
  }
  if (result.status === 0) {
    if (result.data === undefined) throw new Error('PoolFuse CLI did not return JSON.');
    return result.data;
  }
  const code = result.data?.error?.code;
  const detail = typeof code === 'string' && /^[a-z0-9_]+$/.test(code) ? ` (${code})` : '';
  const hint = config.bundle ? '' : npmResolutionHint(result, config.version);
  if (hint) throw new Error(`${operation} failed${detail}. ${hint}`);
  throw new Error(`${operation} failed${detail}. Check the PoolFuse lease status.`);
}

export function isAlreadyGoneError(result) {
  const err = result?.data?.error;
  if (!err || typeof err !== 'object') return false;
  const code = typeof err.code === 'string' ? err.code.toLowerCase() : '';
  if (code === 'route_not_found') return false;
  if (ALREADY_GONE_CODES.has(code)) {
    if (code.endsWith('_not_found')) return err.status === 404;
    return true;
  }
  return code === 'not_found' && err.status === 404;
}

function isRetryableDeleteResult(result, config) {
  if (isAlreadyGoneError(result) || result.status === 0) return false;
  if (result.error) {
    return result.error.code !== 'ENOENT';
  }
  if (!config.bundle && npmResolutionHint(result, config.version)) return false;
  const err = result.data?.error;
  if (err && typeof err === 'object') {
    const code = typeof err.code === 'string' ? err.code.toLowerCase() : '';
    if (RETRYABLE_DELETE_CODES.has(code)) return true;
    if (typeof err.status === 'number') {
      if (err.status === 429 || (err.status >= 500 && err.status < 600)) return true;
      if (err.status >= 400 && err.status < 500) return false;
    }
  }
  return false;
}

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatErrorDetail(result, config) {
  const err = result?.data?.error;
  const parts = [];
  if (typeof err?.status === 'number') parts.push(`HTTP ${err.status}`);
  if (typeof err?.code === 'string' && /^[a-z0-9_]+$/i.test(err.code)) parts.push(err.code);
  const detail = parts.length ? ` (${parts.join(', ')})` : '';
  if (result?.error) return `${detail}: ${result.error.message}`;
  const hint = config.bundle ? '' : npmResolutionHint(result, config.version);
  if (hint) return `${detail}. ${hint}`;
  return detail;
}

function buildReceiptJson(response, lease, idempotencyKey, secrets) {
  const source =
    response?.receipt && typeof response.receipt === 'object'
      ? response.receipt
      : {
          leaseId: lease.id,
          state: lease.state ?? null,
          provider: lease.provider ?? null,
          region: lease.region ?? null,
          planId: lease.planId ?? null,
          planSlug: lease.planSlug ?? null,
          imageId: lease.imageId ?? null,
          imageSlug: lease.imageSlug ?? null,
          billingSource: lease.billingSource ?? null,
          createdAt: lease.createdAt ?? null,
          expiresAt: lease.expiresAt ?? null,
          ipv4: lease.ipv4 ?? null,
          ipv6: lease.ipv6 ?? null,
          placementIndex: lease.placementIndex ?? 0,
          attempts: Array.isArray(lease.attempts) ? lease.attempts : [],
          reserve: lease.reserve ?? null,
          estimate: lease.estimate ?? null,
          ...(idempotencyKey ? { idempotencyKey } : {}),
        };
  const redacted = redactText(JSON.stringify(source), secrets);
  // Ensure compact single-line output free of raw CR/LF.
  return redacted.replaceAll('\r', '').replaceAll('\n', '');
}

function deriveSshDetails(lease) {
  const ipv4 = lease.ipv4 === null || lease.ipv4 === undefined ? '' : String(lease.ipv4);
  if (ipv4 && !isIPv4(ipv4)) throw new Error('Invalid lease IPv4 address.');
  const ipv6 = lease.ipv6 === null || lease.ipv6 === undefined ? '' : String(lease.ipv6);
  if (ipv6 && !isIPv6(ipv6)) throw new Error('Invalid lease IPv6 address.');
  const sshPort =
    Number.isInteger(lease.sshPort) && lease.sshPort > 0 && lease.sshPort <= 65535
      ? String(lease.sshPort)
      : '22';
  const sshUser =
    typeof lease.sshUser === 'string' && SSH_USER_PATTERN.test(lease.sshUser)
      ? lease.sshUser
      : 'root';
  const target = ipv4 || ipv6;
  const sshCommand = target
    ? sshPort === '22'
      ? `ssh ${sshUser}@${target}`
      : `ssh -p ${sshPort} ${sshUser}@${target}`
    : '';
  return { ipv4, ipv6, sshPort, sshUser, sshCommand };
}

function emitMetadataOutputs(outputPath, lease, response, idempotencyKey, secrets) {
  const provider = typeof lease.provider === 'string' ? lease.provider : '';
  const region = typeof lease.region === 'string' ? lease.region : '';
  const plan =
    typeof lease.planSlug === 'string' && lease.planSlug
      ? lease.planSlug
      : typeof lease.planId === 'string'
        ? lease.planId
        : '';
  const billingSource = typeof lease.billingSource === 'string' ? lease.billingSource : '';
  const receipt = buildReceiptJson(response, lease, idempotencyKey, secrets);
  appendKv(outputPath, 'GITHUB_OUTPUT', 'provider', provider);
  appendKv(outputPath, 'GITHUB_OUTPUT', 'region', region);
  appendKv(outputPath, 'GITHUB_OUTPUT', 'plan', plan);
  appendKv(outputPath, 'GITHUB_OUTPUT', 'billing-source', billingSource);
  appendKv(outputPath, 'GITHUB_OUTPUT', 'receipt', receipt);
}

function attachSignalHandlers(signalState) {
  const handle = (signal) => {
    signalState.interrupted = true;
    signalState.signal = signal;
    // While create is in flight, let it finish flushing stdout within the runner grace window
    // so we can persist leaseId before exiting instead of orphaning a newly created VM.
    if (signalState.forwardSignals && signalState.child) {
      try {
        signalState.child.kill('SIGTERM');
      } catch {
        // Child already exited.
      }
    }
  };
  process.on('SIGINT', handle);
  process.on('SIGTERM', handle);
  return () => {
    process.off('SIGINT', handle);
    process.off('SIGTERM', handle);
  };
}

export async function runMain(env = process.env) {
  const mask = createMasker(process.stdout);
  const config = resolveCommonConfig(env, mask);
  requireCredentials(config);

  const outputPath = env.GITHUB_OUTPUT;
  const statePath = env.GITHUB_STATE;
  if (!outputPath) throw new Error('GITHUB_OUTPUT is not set.');
  if (!statePath) throw new Error('GITHUB_STATE is not set.');

  parseKeep(getInput(env, 'keep'));

  const credential = resolveAlias(
    getInput(env, 'credential-id'),
    'credential-id',
    getInput(env, 'connection'),
    'connection',
  );
  const plan = getInput(env, 'plan');
  const region = getInput(env, 'region');
  const image = getInput(env, 'image');
  const ttl = getInput(env, 'ttl') || '30m';
  const maxUsd = getInput(env, 'max-usd');
  const waitTimeout = getInput(env, 'wait-timeout') || '5m';
  const fallbacks = parseFallbacks(getInput(env, 'fallback'));
  let publicKey = getInput(env, 'ssh-public-key');
  const keyId = getInput(env, 'ssh-key-id');
  const password = config.password;

  if ([credential, plan, region, image, ttl].some((value) => !value)) {
    throw new Error('Supply the credential-id (or connection), plan, region, image and ttl inputs.');
  }
  if ([publicKey, keyId, password].filter(Boolean).length !== 1) {
    throw new Error('Supply exactly one of ssh-public-key, ssh-key-id or password.');
  }
  if (maxUsd && !MAX_USD_PATTERN.test(maxUsd)) {
    throw new Error('Supply max-usd as a USD decimal such as 0.10.');
  }
  if (publicKey && publicKey.trimStart().startsWith('@')) {
    throw new Error('Supply the OpenSSH public key content.');
  }

  const signalState = { interrupted: false, signal: null, child: null, forwardSignals: true };
  const detachSignals = attachSignalHandlers(signalState);
  const secrets = [config.apiSecret, password];

  try {
    const runCli = createCliRunner({ env, config, mask, signalState });

    if (keyId) {
      const lookup = requireSuccess(
        await runCli(['ssh-keys', 'list'], { timeoutMs: 45_000 }),
        'SSH key lookup',
        config,
      );
      if (signalState.interrupted) {
        process.exitCode = signalState.signal === 'SIGINT' ? 130 : 143;
        return;
      }
      publicKey = lookup?.data?.find(
        (key) => key.id === keyId && (key.status ?? 'active') === 'active',
      )?.publicKey;
      if (!publicKey) throw new Error('The PoolFuse SSH key ID was not found.');
    }

    if (signalState.interrupted) {
      process.exitCode = signalState.signal === 'SIGINT' ? 130 : 143;
      return;
    }

    const access = password ? ['--password-stdin'] : [`--ssh-public-key=${publicKey}`];
    const args = [
      'lease',
      'create',
      `--credential=${credential}`,
      `--plan=${plan}`,
      `--region=${region}`,
      `--image=${image}`,
      `--ttl=${ttl}`,
      ...(maxUsd ? [`--max-usd=${maxUsd}`] : []),
      ...fallbacks.map((entry) => `--fallback=${entry}`),
      ...access,
    ];

    const createStarted = performance.now();
    signalState.forwardSignals = false;
    let createResult;
    try {
      createResult = await runCli(args, {
        input: password || undefined,
        timeoutMs: CREATE_TIMEOUT_MS,
      });
    } finally {
      signalState.forwardSignals = true;
    }

    // Unconditionally extract and persist any valid lease ID from parsed stdout BEFORE checking
    // status, signal, timeout, or optional fields so post always cleans up instead of orphaning.
    const parsedLease = createResult.data?.lease;
    const parsedLeaseId = typeof parsedLease?.id === 'string' ? parsedLease.id : '';
    let persistedLeaseId = false;
    if (LEASE_ID_PATTERN.test(parsedLeaseId)) {
      appendKv(statePath, 'GITHUB_STATE', 'leaseId', parsedLeaseId);
      appendKv(outputPath, 'GITHUB_OUTPUT', 'lease-id', parsedLeaseId);
      if (Number.isFinite(Date.parse(parsedLease?.expiresAt))) {
        appendKv(outputPath, 'GITHUB_OUTPUT', 'expires-at', parsedLease.expiresAt);
      }
      persistedLeaseId = true;
    }

    if (signalState.interrupted) {
      process.exitCode = signalState.signal === 'SIGINT' ? 130 : 143;
      return;
    }

    const createData = requireSuccess(createResult, 'Lease create', config);
    const createLease = createData?.lease;
    if (!persistedLeaseId || !LEASE_ID_PATTERN.test(createLease?.id ?? '')) {
      throw new Error('Invalid lease ID in the create receipt.');
    }
    if (!Number.isFinite(Date.parse(createLease.expiresAt))) {
      throw new Error('Invalid relay deadline.');
    }
    const createIdempotencyKey =
      typeof createData.idempotencyKey === 'string' ? createData.idempotencyKey : undefined;

    console.log(
      `Lease ${createLease.id} accepted after ${formatSeconds(performance.now() - createStarted)} (observed). Deadline ${createLease.expiresAt}.`,
    );

    const waitStarted = performance.now();
    const waitDurationMs = durationToMs(waitTimeout);
    const waitProcessTimeoutMs = Math.min(
      3_600_000,
      Math.max(60_000, (waitDurationMs ?? 300_000) + 60_000),
    );
    const waitResult = await runCli(
      ['lease', 'wait', createLease.id, '--for', 'running', `--timeout=${waitTimeout}`],
      { timeoutMs: waitProcessTimeoutMs },
    );
    if (signalState.interrupted) {
      process.exitCode = signalState.signal === 'SIGINT' ? 130 : 143;
      return;
    }

    let waitData;
    try {
      waitData = requireSuccess(waitResult, 'Lease readiness', config);
    } catch (error) {
      emitMetadataOutputs(outputPath, createLease, createData, createIdempotencyKey, secrets);
      throw error;
    }

    const runningLease = waitData?.lease ?? createLease;
    const ssh = deriveSshDetails(runningLease);
    appendKv(outputPath, 'GITHUB_OUTPUT', 'ipv4', ssh.ipv4);
    appendKv(outputPath, 'GITHUB_OUTPUT', 'ipv6', ssh.ipv6);
    appendKv(outputPath, 'GITHUB_OUTPUT', 'ssh-port', ssh.sshPort);
    appendKv(outputPath, 'GITHUB_OUTPUT', 'ssh-user', ssh.sshUser);
    appendKv(outputPath, 'GITHUB_OUTPUT', 'ssh-command', ssh.sshCommand);
    if (
      typeof runningLease.expiresAt === 'string' &&
      Number.isFinite(Date.parse(runningLease.expiresAt)) &&
      runningLease.expiresAt !== createLease.expiresAt
    ) {
      appendKv(outputPath, 'GITHUB_OUTPUT', 'expires-at', runningLease.expiresAt);
    }
    emitMetadataOutputs(outputPath, runningLease, waitData, createIdempotencyKey, secrets);

    console.log(
      `Lease ${createLease.id} running after ${formatSeconds(performance.now() - waitStarted)} of observed waiting.`,
    );
  } finally {
    detachSignals();
  }
}

async function performCleanup({ env, config, mask, leaseId, retryDelaysMs = DEFAULT_DELETE_RETRY_DELAYS_MS }) {
  if (!leaseId) {
    console.warn(
      '::warning::No lease ID was saved before the step exited or was cancelled. Not retrying create; any accepted lease remains bounded by its TTL deadline.',
    );
    return;
  }
  if (!LEASE_ID_PATTERN.test(leaseId)) {
    console.error('::error::Saved lease ID is invalid; refusing to skip cleanup silently.');
    process.exitCode = 1;
    return;
  }

  requireCredentials(config);
  const runCli = createCliRunner({ env, config, mask });
  const started = performance.now();
  let deleteResult;
  const maxAttempts = retryDelaysMs.length + 1;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    deleteResult = await runCli(['lease', 'delete', leaseId], {
      timeoutMs: CLEANUP_DELETE_TIMEOUT_MS,
    });
    if (attempt < maxAttempts && isRetryableDeleteResult(deleteResult, config)) {
      const delayMs = retryDelaysMs[attempt - 1];
      console.warn(
        `::warning::Transient failure deleting lease ${leaseId} (attempt ${attempt}/${maxAttempts})${formatErrorDetail(deleteResult, config)}. Retrying in ${delayMs}ms.`,
      );
      await sleepMs(delayMs);
      continue;
    }
    break;
  }
  const acceptedAt = performance.now();

  if (isAlreadyGoneError(deleteResult)) {
    console.log(`Lease ${leaseId} not found for this key or already deleted.`);
    return;
  }

  const lease = deleteResult.data?.lease;
  if (deleteResult.status !== 0 || !lease) {
    console.error(
      `::error::Failed to delete lease ${leaseId}${formatErrorDetail(deleteResult, config)}. The lease may still be running until its TTL deadline.`,
    );
    process.exitCode = 1;
    return;
  }
  if (lease.absenceConfirmed === true) {
    console.log(
      `Lease deletion confirmed by the provider after ${formatSeconds(acceptedAt - started)} (observed).`,
    );
    return;
  }
  if (TERMINAL_GONE_STATES.has(lease.state)) {
    console.log(`Lease ${leaseId} is already terminated (${lease.state}). Cleanup succeeded.`);
    return;
  }
  if (lease.state === 'needs_attention') {
    console.error(
      `::error::Lease ${leaseId} teardown is halted and needs operator attention. Do not treat it as deleted.`,
    );
    process.exitCode = 7;
    return;
  }
  if (lease.state === 'overdue') {
    console.error(
      `::error::Lease ${leaseId} deletion is overdue after ${formatSeconds(performance.now() - started)} of observed cleanup. The relay continues cleanup.`,
    );
    process.exitCode = 8;
    return;
  }

  console.log(
    `Lease deletion accepted after ${formatSeconds(acceptedAt - started)} (observed). Provider confirmation is pending.`,
  );
  const wait = await runCli(['lease', 'wait', leaseId, '--for', 'deleted', '--timeout=30s'], {
    timeoutMs: CLEANUP_WAIT_TIMEOUT_MS,
  });
  if (isAlreadyGoneError(wait)) {
    console.log(`Lease ${leaseId} not found for this key or already deleted.`);
  } else if (wait.status === 0 && wait.data?.lease?.absenceConfirmed === true) {
    console.log(
      `Lease deletion confirmed by the provider after ${formatSeconds(performance.now() - started)} of observed cleanup.`,
    );
  } else if (wait.status === 8 || wait.data?.lease?.state === 'overdue') {
    console.error(
      `::error::Lease ${leaseId} deletion is overdue after ${formatSeconds(performance.now() - started)} of observed cleanup. The relay continues cleanup.`,
    );
    process.exitCode = 8;
  } else if (
    wait.data?.error?.code === 'lease_needs_attention' ||
    wait.data?.lease?.state === 'needs_attention'
  ) {
    console.error(
      `::error::Lease ${leaseId} teardown is halted and needs operator attention. Do not treat it as deleted.`,
    );
    process.exitCode = 7;
  } else if (
    TERMINAL_GONE_STATES.has(wait.data?.lease?.state) ||
    wait.data?.error?.code === 'lease_failed'
  ) {
    console.log(`Lease ${leaseId} is already terminated. Cleanup succeeded.`);
  } else {
    console.warn(
      `::warning::Provider confirmation is pending for lease ${leaseId} after ${formatSeconds(performance.now() - started)} of observed cleanup. Deletion was accepted; the TTL deadline remains authoritative.`,
    );
  }
}

export async function runPost(env = process.env) {
  const mask = createMasker(process.stdout);
  const config = resolveCommonConfig(env, mask);
  const keep = parseKeep(getInput(env, 'keep'));
  const leaseId = (env.STATE_leaseId ?? '').trim();

  if (keep) {
    console.log(
      `Skipping automatic lease cleanup${leaseId ? ` for ${leaseId}` : ''} because keep is true.`,
    );
    return;
  }
  await performCleanup({ env, config, mask, leaseId });
}

export async function runCleanup(env = process.env) {
  const mask = createMasker(process.stdout);
  const config = resolveCommonConfig(env, mask);
  const leaseId = getInput(env, 'lease-id');
  await performCleanup({ env, config, mask, leaseId });
}

async function cliEntrypoint() {
  const mode = process.argv[2];
  try {
    if (mode === 'main') await runMain();
    else if (mode === 'post') await runPost();
    else if (mode === 'cleanup') await runCleanup();
    else throw new Error('Unknown lease action mode.');
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (mode === 'post' || mode === 'cleanup') {
      const leaseId =
        mode === 'post' ? (process.env.STATE_leaseId ?? '').trim() : getInput(process.env, 'lease-id');
      const suffix = LEASE_ID_PATTERN.test(leaseId) ? ` for lease ${leaseId}` : '';
      console.error(`::error::Lease cleanup failed${suffix}: ${message}`);
    } else {
      console.error(message);
    }
    process.exitCode = 1;
  }
}

function isDirectExecution() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  await cliEntrypoint();
}
