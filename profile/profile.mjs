import { spawn } from 'node:child_process';
import { access, appendFile, readFile, stat, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isIP } from 'node:net';

const MAX_JSON = 16 * 1024;
const MAX_SCRIPT = 4 * 1024 * 1024;
const env = process.env;
const host = env.INPUT_HOST || '';
const user = env.INPUT_USER || 'root';
const key = env.INPUT_SSH_KEY || '';
const knownHosts = env.INPUT_KNOWN_HOSTS || '';
const workloadPath = env.INPUT_WORKLOAD_SCRIPT || '';
const actionPath = env.GITHUB_ACTION_PATH || dirname(fileURLToPath(import.meta.url));
let reportPath = '';
let metadata = null;

function reportFilePath(value) {
  if (!value) return '';
  if (/[\r\n\0]/.test(value)) throw new Error('report-file must be a valid local file path');
  return resolve(value);
}

function contextValue(name, pattern, label) {
  const value = env[name];
  if (value === undefined || value === '') return undefined;
  if (!pattern.test(value)) throw new Error(`${label} is invalid`);
  return value;
}

function reportMetadata() {
  const values = {
    leaseId: contextValue('INPUT_LEASE_ID', /^l[a-f0-9]{31}$/, 'lease-id'),
    plan: contextValue('INPUT_PLAN', /^[a-z0-9][a-z0-9._-]{0,63}$/, 'plan'),
    image: contextValue('INPUT_IMAGE', /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/, 'image'),
    region: contextValue('INPUT_REGION', /^[a-z0-9][a-z0-9-]{0,31}$/, 'region'),
    workloadRevision: contextValue(
      'INPUT_WORKLOAD_REVISION',
      /^[A-Za-z0-9][A-Za-z0-9._:@+/-]{0,127}$/,
      'workload-revision',
    ),
  };
  const present = Object.entries(values).filter(([, value]) => value !== undefined);
  return present.length ? Object.fromEntries(present) : null;
}

async function readableFile(path, label, maxBytes) {
  if (!path || /[\r\n\0]/.test(path)) throw new Error(`${label} must be a valid local file path`);
  const info = await stat(path).catch(() => {
    throw new Error(`${label} is not accessible`);
  });
  if (!info.isFile() || (maxBytes && info.size > maxBytes))
    throw new Error(
      `${label} must be a regular file${maxBytes ? ` no larger than ${maxBytes} bytes` : ''}`,
    );
  await access(path, constants.R_OK).catch(() => {
    throw new Error(`${label} is not readable`);
  });
}

function run(args, { input, timeout = 15000, stream = false, maxOutput = MAX_JSON } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('ssh', args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let output = Buffer.alloc(0),
      overflow = false,
      timedOut = false;
    const timer = timeout
      ? setTimeout(() => {
          timedOut = true;
          child.kill('SIGKILL');
        }, timeout)
      : null;
    if (stream) child.stdout.pipe(process.stdout, { end: false });
    else
      child.stdout.on('data', (chunk) => {
        if (output.length + chunk.length <= maxOutput) output = Buffer.concat([output, chunk]);
        else {
          overflow = true;
          child.kill('SIGKILL');
        }
      });
    child.stderr.pipe(process.stderr, { end: false });
    child.on('error', (error) => {
      if (timer) clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      if (timedOut) return reject(new Error('SSH command timed out'));
      if (overflow) return reject(new Error('SSH response exceeded its size limit'));
      resolve({ code: code ?? 255, output: output.toString('utf8') });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

function telemetry(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }
  if (
    !data ||
    typeof data !== 'object' ||
    Array.isArray(data) ||
    data.version !== 1 ||
    !Number.isSafeInteger(data.elapsedMs) ||
    data.elapsedMs < 0 ||
    !['cgroup-v2', 'elapsed-only'].includes(data.source)
  )
    return null;
  for (const name of [
    'exitCode',
    'cpuUsageUs',
    'memoryPeakBytes',
    'oomKills',
    'cpuPressureUs',
    'memoryPressureUs',
    'ioPressureUs',
  ]) {
    if (data[name] !== null && (!Number.isSafeInteger(data[name]) || data[name] < 0)) return null;
  }
  if (data.exitCode !== null && data.exitCode > 255) return null;
  for (const name of ['onlineCpus', 'memoryTotalBytes']) {
    if (data[name] === undefined) data[name] = null;
    if (data[name] !== null && (!Number.isSafeInteger(data[name]) || data[name] <= 0)) return null;
  }
  return data;
}

function summary(readyMs, readyStatus, data) {
  const lines = [
    '## VPS workload profile',
    '',
    `- Guest readiness: ${readyStatus} (${readyMs} ms observed)`,
  ];
  if (!data)
    return [
      ...lines,
      '- Telemetry: unavailable or invalid; resource observations are partial.',
      '',
    ].join('\n');
  lines.push(
    `- Workload duration: ${data.exitCode === null ? 'unconfirmed' : `${data.elapsedMs} ms`}`,
    `- Telemetry source: ${data.source}`,
    `- Workload exit code: ${data.exitCode ?? 'unavailable'}`,
  );
  for (const [name, label, unit] of [
    ['onlineCpus', 'Online CPUs', ''],
    ['memoryTotalBytes', 'Total memory', 'bytes'],
    ['cpuUsageUs', 'CPU usage', 'µs'],
    ['memoryPeakBytes', 'Peak memory', 'bytes'],
    ['oomKills', 'OOM kills', ''],
    ['cpuPressureUs', 'CPU pressure', 'µs'],
    ['memoryPressureUs', 'Memory pressure', 'µs'],
    ['ioPressureUs', 'I/O pressure', 'µs'],
  ])
    lines.push(
      `- ${label}: ${data[name] === null ? 'unavailable' : `${data[name]}${unit ? ` ${unit}` : ''}`}`,
    );
  if (data.elapsedMs > 0 && data.cpuUsageUs !== null)
    lines.push(
      `- Average CPU load: ${(data.cpuUsageUs / (data.elapsedMs * 1000)).toFixed(2)} cores`,
    );
  const advisory = [];
  // For runs of at least 30s, a stall total of 20% of elapsed time warrants investigation.
  const sustainedPressure = (stallUs) =>
    data.elapsedMs >= 30_000 && stallUs !== null && stallUs >= data.elapsedMs * 200;
  if (sustainedPressure(data.cpuPressureUs))
    advisory.push('Sustained CPU pressure was observed; compare CPU capacity for this workload.');
  if ((data.oomKills ?? 0) > 0 || sustainedPressure(data.memoryPressureUs))
    advisory.push('OOM kills or sustained memory pressure were observed; investigate memory.');
  if (sustainedPressure(data.ioPressureUs))
    advisory.push('Sustained I/O pressure was observed; check I/O.');
  if (
    data.exitCode === 0 &&
    data.elapsedMs >= 30_000 &&
    data.memoryPeakBytes !== null &&
    data.memoryTotalBytes !== null &&
    data.memoryPeakBytes < data.memoryTotalBytes / 2 &&
    data.oomKills === 0 &&
    data.memoryPressureUs === 0
  )
    advisory.push(
      'Memory peak was below half of total memory with no observed OOM kills or memory pressure; compare a smaller RAM configuration on representative repeats.',
    );
  if (advisory.length) lines.push('', ...advisory.map((s) => `- ${s}`));
  if (
    [
      'cpuUsageUs',
      'memoryPeakBytes',
      'oomKills',
      'cpuPressureUs',
      'memoryPressureUs',
      'ioPressureUs',
    ].some((k) => data[k] === null)
  )
    lines.push('', 'Some resource observations are unavailable; this profile is partial.');
  lines.push('');
  return lines.join('\n');
}

const READINESS_LABELS = {
  'cloud-init-completed': 'cloud-init completed',
  'cloud-init-unavailable': 'cloud-init unavailable',
  'check-completed': 'check completed',
  failed: 'failed or unavailable',
};

const RESOURCE_METRICS = [
  ['cpu.usageUs', 'cpuUsageUs'],
  ['cpu.pressureSomeTotalUs', 'cpuPressureUs'],
  ['memory.peakBytes', 'memoryPeakBytes'],
  ['memory.oomKills', 'oomKills'],
  ['memory.pressureSomeTotalUs', 'memoryPressureUs'],
  ['io.pressureSomeTotalUs', 'ioPressureUs'],
];

function reportDocument(state) {
  const data = state.data;
  const metrics = {
    cpu: {
      usageUs: data?.cpuUsageUs ?? null,
      pressureSomeTotalUs: data?.cpuPressureUs ?? null,
    },
    memory: {
      peakBytes: data?.memoryPeakBytes ?? null,
      oomKills: data?.oomKills ?? null,
      pressureSomeTotalUs: data?.memoryPressureUs ?? null,
    },
    io: { pressureSomeTotalUs: data?.ioPressureUs ?? null },
    capacity: {
      onlineCpus: data?.onlineCpus ?? null,
      memoryTotalBytes: data?.memoryTotalBytes ?? null,
    },
  };
  const missingMetrics = RESOURCE_METRICS.filter(([, field]) => data?.[field] == null).map(
    ([path]) => path,
  );
  const observedMetrics = RESOURCE_METRICS.length - missingMetrics.length;
  const telemetryStatus =
    observedMetrics === 0 ? 'unavailable' : missingMetrics.length ? 'partial' : 'complete';
  const exitCode = data?.exitCode ?? null;
  const durationMs = exitCode === null ? null : data.elapsedMs;
  return {
    schema: 'monovps.lease-profile',
    version: 1,
    ...(metadata ? { metadata } : {}),
    readiness: { status: state.readiness, observedMs: state.readyMs },
    workload: {
      status: !state.started
        ? 'not-run'
        : exitCode === null
          ? 'unknown'
          : exitCode === 0
            ? 'succeeded'
            : 'failed',
      exitCode,
      durationMs,
      durationObserved: durationMs !== null,
      transportExitCode: state.transportExitCode,
    },
    telemetry: {
      status: telemetryStatus,
      source: data?.source ?? null,
      complete: missingMetrics.length === 0,
      observedMetrics,
      expectedMetrics: RESOURCE_METRICS.length,
      missingMetrics,
      metrics,
    },
    failures: state.failures,
  };
}

async function publishReport(state) {
  if (!reportPath) return;
  try {
    await writeFile(reportPath, `${JSON.stringify(reportDocument(state), null, 2)}\n`);
  } catch {
    console.error('Could not write report file.');
  }
}

async function publishSummary(readyMs, readyStatus, data) {
  const report = summary(readyMs, READINESS_LABELS[readyStatus] ?? readyStatus, data);
  console.log(report);
  if (env.GITHUB_STEP_SUMMARY) {
    try {
      await appendFile(env.GITHUB_STEP_SUMMARY, `${report}\n`);
    } catch {
      console.error('Could not write step summary.');
    }
  }
}

async function main() {
  reportPath = reportFilePath(env.INPUT_REPORT_FILE || '');
  metadata = reportPath ? reportMetadata() : null;
  if (isIP(host) !== 4) throw new Error('host must be a valid IPv4 address');
  if (!/^[a-z_][a-z0-9_-]{0,31}\$?$/.test(user))
    throw new Error('user must be a valid SSH username');
  await Promise.all([
    readableFile(key, 'SSH key'),
    readableFile(knownHosts, 'known-hosts'),
    readableFile(workloadPath, 'workload script', MAX_SCRIPT),
  ]);
  const guestPath = join(actionPath, 'guest-profile.sh');
  await readableFile(guestPath, 'guest profiler', MAX_SCRIPT);
  const [guest, workload] = await Promise.all([readFile(guestPath), readFile(workloadPath)]);
  const pinnedHosts = resolve(knownHosts).replaceAll('%', '%%').replace(/[\\"]/g, '\\$&');
  const sshArgs = [
    '-F',
    '/dev/null',
    '-T',
    '-o',
    'IdentityAgent=none',
    '-o',
    'UpdateHostKeys=no',
    '-o',
    'BatchMode=yes',
    '-o',
    'IdentitiesOnly=yes',
    '-o',
    'StrictHostKeyChecking=yes',
    '-o',
    `UserKnownHostsFile="${pinnedHosts}"`,
    '-o',
    'GlobalKnownHostsFile=/dev/null',
    '-o',
    'ConnectTimeout=10',
    '-o',
    'ServerAliveInterval=15',
    '-o',
    'ServerAliveCountMax=3',
    '-i',
    resolve(key),
  ];
  const ssh = (command, options, extra = []) =>
    run([...sshArgs, ...extra, '--', `${user}@${host}`, command], options);
  let remote;
  let workloadExit = 1;
  let readyMs = 0;
  let readiness = 'failed';
  let data = null;
  let started = false;
  let transportExitCode = null;
  const failures = [];
  const fail = (code) => {
    if (!failures.includes(code)) failures.push(code);
  };
  const start = performance.now();
  try {
    let ready;
    try {
      ready = await ssh(
        "if command -v cloud-init >/dev/null 2>&1; then cloud-init status --wait >&2 && printf 'cloud-init'; else printf 'no-cloud-init'; fi",
        { timeout: 300000 },
        ['-o', 'ConnectionAttempts=10'],
      );
    } catch (error) {
      fail('readiness-ssh-failed');
      throw error;
    }
    readyMs = Math.round(performance.now() - start);
    if (ready.code !== 0) {
      fail('readiness-failed');
      throw new Error(`Guest readiness check failed (SSH exit ${ready.code})`);
    }
    readiness =
      ready.output === 'cloud-init'
        ? 'cloud-init-completed'
        : ready.output === 'no-cloud-init'
          ? 'cloud-init-unavailable'
          : 'check-completed';
    const tmp = await ssh('mktemp -d /tmp/monovps-job.XXXXXXXXXX');
    remote = tmp.output.trim();
    if (tmp.code !== 0 || !/^\/tmp\/monovps-job\.[A-Za-z0-9]{10}$/.test(remote)) {
      remote = undefined;
      fail('remote-directory-failed');
      throw new Error('Could not create a valid remote job directory');
    }
    for (const [name, contents] of [
      ['guest-profile.sh', guest],
      ['workload.sh', workload],
    ]) {
      const upload = await ssh(`umask 077; cat > ${remote}/${name}`, { input: contents });
      if (upload.code !== 0) {
        fail('upload-failed');
        throw new Error(`Could not upload ${name} (SSH exit ${upload.code})`);
      }
    }
    console.log('Starting workload; output follows:');
    started = true;
    let result;
    try {
      result = await ssh(`cd ${remote} && bash ./guest-profile.sh ./workload.sh ./profile.json`, {
        timeout: 0,
        stream: true,
      });
    } catch (error) {
      fail('workload-ssh-failed');
      throw error;
    }
    workloadExit = result.code;
    transportExitCode = result.code;
    try {
      const fetched = await ssh(`cat ${remote}/profile.json`, { timeout: 15000 });
      if (fetched.code === 0) {
        data = telemetry(fetched.output);
        if (!data) fail('telemetry-invalid');
      } else {
        fail('telemetry-unavailable');
      }
    } catch (error) {
      fail('telemetry-unavailable');
      console.error(`Telemetry unavailable: ${error.message}`);
    }
    if (!data) {
      if (!failures.some((code) => code.startsWith('telemetry-'))) fail('telemetry-unavailable');
      console.error('Telemetry unavailable or invalid; workload result is preserved.');
    }
    if (workloadExit !== 0) console.error(`Workload or SSH failed with exit code ${workloadExit}.`);
  } finally {
    if (readiness === 'failed') readyMs = Math.round(performance.now() - start);
    await publishSummary(readyMs, readiness, data);
    await publishReport({ readiness, readyMs, started, transportExitCode, data, failures });
    if (remote) {
      try {
        const cleanup = await ssh(`rm -rf -- ${remote}`, { timeout: 15000 });
        if (cleanup.code !== 0) console.error('Could not remove remote job directory.');
      } catch {
        console.error('Could not remove remote job directory.');
      }
    }
  }
  process.exitCode = workloadExit;
}

main().catch((error) => {
  console.error(`Profile failed: ${error.message}`);
  process.exitCode = 1;
});
