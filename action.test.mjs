import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, delimiter, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { buildCliEnv, isAlreadyGoneError, resolveCliInvocation } from './lease.mjs';

const here = (file) => new URL(file, import.meta.url);
const actionDir = dirname(fileURLToPath(here('action.yml')));
const readYaml = (file) => parse(readFileSync(here(file), 'utf8'));
const action = readYaml('action.yml');
const cleanup = readYaml('cleanup/action.yml');
const actionSource = readFileSync(here('action.yml'), 'utf8');
const readmeSource = readFileSync(here('README.md'), 'utf8');
const version = '0.1.6';

const leaseId = 'l0123456789abcdef0123456789abcde';
const deadline = '2026-12-07T12:30:00.000Z';
const publicKey =
  'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJpZJSSbqJBd/cMRb8WH/P61bZ9Osn3D65PmT1a3PU2L ci';

test('action.yml uses native node24 post cleanup and preserves v1.0.0 plus monorepo contracts', () => {
  assert.equal(action.runs.using, 'node24');
  assert.equal(action.runs.main, 'main.mjs');
  assert.equal(action.runs.post, 'post.mjs');
  assert.equal(action.runs['post-if'], 'always()');
  assert.equal(action.inputs['cli-version'].default, version);
  assert.equal(cleanup.inputs['cli-version'].default, version);
  assert.equal(action.inputs.keep.default, 'false');
  assert.equal(action.inputs['api-url'].default, 'https://api.poolfuse.com');

  for (const publishedInput of [
    'api-key-id',
    'api-secret',
    'api-url',
    'credential-id',
    'plan',
    'region',
    'image',
    'ttl',
    'max-usd',
    'ssh-public-key',
    'fallback',
    'wait-timeout',
    'poolfuse-version',
    'keep',
    'api-key-secret',
    'connection',
    'ssh-key-id',
    'password',
    'cli-version',
    'cli-bundle',
  ]) {
    assert.ok(publishedInput in action.inputs, `missing input ${publishedInput}`);
  }

  assert.deepEqual(Object.keys(action.outputs), [
    'lease-id',
    'ipv4',
    'ipv6',
    'ssh-port',
    'ssh-user',
    'ssh-command',
    'provider',
    'region',
    'plan',
    'billing-source',
    'expires-at',
    'receipt',
  ]);
  for (const outputMeta of Object.values(action.outputs)) {
    assert.equal(outputMeta.value, undefined);
  }

  assert.match(actionSource, /BYOC/);
  assert.doesNotMatch(actionSource, /Hetzner/i);
  assert.doesNotMatch(readmeSource, /Hetzner/i);
  const retiredAcronym = ['BYO', 'K'].join('');
  assert.doesNotMatch(actionSource, new RegExp(retiredAcronym));
  assert.doesNotMatch(readmeSource, new RegExp(retiredAcronym));
  assert.doesNotMatch(actionSource, /\u2014/);
  assert.doesNotMatch(readmeSource, /\u2014/);
  assert.match(cleanup.runs.steps[0].run, /cleanup\.mjs"$/);
});

test('example workflow is valid YAML and documents native post cleanup with optional idempotent cleanup', () => {
  const workflow = readYaml('examples/poolfuse-lease.example.yml');
  const steps = workflow.jobs['use-lease'].steps;
  assert.deepEqual(workflow.on, { workflow_dispatch: null });
  const create = steps.find(({ id }) => id === 'lease');
  assert.equal(create.uses, 'poolfuse/lease@v1');
  assert.equal(create.with.ttl, '30m');
  const last = steps.at(-1);
  assert.equal(last.uses, 'poolfuse/lease/cleanup@v1');
  assert.equal(last.if, 'always()');
});

function parseKv(text) {
  const map = {};
  for (const line of text.split('\n')) {
    if (!line) continue;
    const eq = line.indexOf('=');
    assert.ok(eq > 0, `invalid kv line: ${line}`);
    map[line.slice(0, eq)] = line.slice(eq + 1);
  }
  return map;
}

function fixture(t) {
  const dir = mkdtempSync(join(actionDir, '.test-run-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const binDir = join(dir, 'bin');
  mkdirSync(binDir);
  const calls = join(dir, 'calls.jsonl');
  const out = join(dir, 'outputs');
  const state = join(dir, 'state');
  const configFile = join(dir, 'scenario.json');
  const bundle = join(dir, 'trusted CLI.mjs');
  const signalFile = join(dir, 'wait-started');

  writeFileSync(
    bundle,
    `import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ args, bundle: true, envKeys: Object.keys(process.env) }) + '\\n');
const verb = args[1];
const lease = {
  id: ${JSON.stringify(leaseId)},
  state: verb === 'wait' ? 'running' : 'provisioning',
  provider: 'digitalocean',
  region: 'nyc3',
  planId: 's-2vcpu-4gb',
  planSlug: 's-2vcpu-4gb',
  imageId: 'ubuntu-24-04-x64',
  imageSlug: 'ubuntu-24.04',
  billingSource: 'byoc_relay',
  ipv4: verb === 'wait' ? '192.0.2.5' : null,
  ipv6: null,
  expiresAt: ${JSON.stringify(deadline)},
  absenceConfirmed: false,
  placementIndex: 0,
  attempts: [],
};
console.log(JSON.stringify({ lease }));
`,
  );

  writeFileSync(
    join(binDir, 'npx'),
    `#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
const input = readFileSync(0, 'utf8');
const cfg = existsSync(${JSON.stringify(configFile)})
  ? JSON.parse(readFileSync(${JSON.stringify(configFile)}, 'utf8'))
  : {};
const scenario = cfg.scenario || '';
const stateText = existsSync(${JSON.stringify(state)}) ? readFileSync(${JSON.stringify(state)}, 'utf8') : '';
const outputText = existsSync(${JSON.stringify(out)}) ? readFileSync(${JSON.stringify(out)}, 'utf8') : '';
appendFileSync(${JSON.stringify(calls)}, JSON.stringify({
  args,
  input,
  stateAtCall: stateText,
  outputAtCall: outputText,
  env: process.env,
}) + '\\n');

function main() {
  if (scenario === 'missing-cli') {
    console.error('npm error code E404');
    console.error('npm error 404 Not Found - GET https://registry.npmjs.org/poolfuse - Not found');
    process.exit(1);
  }

  const verb = args[6];
  const lease = {
    id: ${JSON.stringify(leaseId)},
    state: verb === 'wait' ? 'running' : 'provisioning',
    provider: 'digitalocean',
    region: 'nyc3',
    planId: 's-2vcpu-4gb-native',
    planSlug: 's-2vcpu-4gb',
    imageId: 'ubuntu-24-04-x64',
    imageSlug: 'ubuntu-24.04',
    billingSource: 'byoc_relay',
    ipv4: verb === 'wait' ? '192.0.2.5' : null,
    ipv6: verb === 'wait' ? '2001:db8::5' : null,
    sshPort: cfg.sshPort,
    sshUser: cfg.sshUser,
    createdAt: '2026-12-07T12:00:00.000Z',
    expiresAt: ${JSON.stringify(deadline)},
    absenceConfirmed: false,
    placementIndex: 0,
    attempts: [{ index: 0, provider: 'digitalocean', region: 'nyc3', outcome: 'created' }],
    reserve: { currency: 'USD', hourlyUsd: '0.03', reservedUsd: '0.02', maxUsd: '0.10', consumedUsd: null },
    estimate: null,
  };

  if (args[5] === 'ssh-keys') {
    console.log(JSON.stringify({ data: [{ id: 'saved-key', status: 'active', publicKey: ${JSON.stringify(publicKey)} }] }));
    return;
  }
  if (verb === 'create' && scenario === 'create-failed') {
    console.log(JSON.stringify({ error: { code: 'fixture_failure', status: 500, message: 'failed' } }));
    process.exit(1);
  }
  if (verb === 'create' && scenario === 'create-hang') {
    writeFileSync(${JSON.stringify(signalFile)}, 'create');
    setTimeout(() => process.exit(143), 400);
    return;
  }
  if (verb === 'create' && scenario === 'create-flush-on-cancel') {
    writeFileSync(${JSON.stringify(signalFile)}, 'create-flush');
    setTimeout(() => {
      console.log(JSON.stringify({ lease, idempotencyKey: 'idem-create-cancel' }));
    }, 150);
    return;
  }
  if (verb === 'create' && scenario === 'create-self-sigterm-with-id') {
    process.stdout.write(JSON.stringify({ lease, idempotencyKey: 'idem-create-sigterm' }) + '\\n', () => {
      process.kill(process.pid, 'SIGTERM');
    });
    return;
  }
  if (verb === 'wait' && args.includes('running')) {
    if (scenario === 'wait-hang') {
      writeFileSync(${JSON.stringify(signalFile)}, 'wait');
      setTimeout(() => process.exit(143), 30000);
      return;
    }
    if (scenario === 'wait-failed') {
      console.log(JSON.stringify({ error: { code: 'lease_failed', status: 500, message: 'boot failed' } }));
      process.exit(7);
    }
    if (scenario === 'no-ips') {
      lease.ipv4 = null;
      lease.ipv6 = null;
    }
    if (scenario === 'ipv6-only') {
      lease.ipv4 = null;
      lease.ipv6 = '2001:db8::9';
    }
    if (scenario === 'wait-password-leak') {
      lease.password = 'GeneratedPass123!';
    }
    console.log(JSON.stringify({ lease, receipt: cfg.receipt }));
    return;
  }
  if (verb === 'delete') {
    if (scenario === 'delete-404') {
      console.log(JSON.stringify({ error: { code: 'lease_not_found', status: 404, message: 'Lease not found' } }));
      process.exit(4);
    }
    if (scenario === 'delete-401-api-key-not-found') {
      console.log(JSON.stringify({ error: { code: 'unauthorized', status: 401, message: 'API key not found' } }));
      process.exit(3);
    }
    if (scenario === 'delete-404-route-not-found') {
      console.log(JSON.stringify({ error: { code: 'route_not_found', status: 404, message: 'Not found' } }));
      process.exit(4);
    }
    if (scenario === 'delete-429-then-confirmed') {
      const attempt = readFileSync(${JSON.stringify(calls)}, 'utf8').trim().split('\\n').filter(Boolean).length;
      if (attempt === 1) {
        console.log(JSON.stringify({ error: { code: 'rate_limited', status: 429, message: 'Slow down' } }));
        process.exit(1);
      }
      lease.state = 'deleted';
      lease.absenceConfirmed = true;
      console.log(JSON.stringify({ lease }));
      return;
    }
    if (scenario === 'delete-ambiguous-null') {
      console.log(JSON.stringify({ error: { code: 'request_ambiguous', status: null, message: 'Request outcome unknown' } }));
      process.exit(1);
    }
    if (scenario === 'delete-ambiguous-404-then-404') {
      const attempt = readFileSync(${JSON.stringify(calls)}, 'utf8').trim().split('\\n').filter(Boolean).length;
      if (attempt === 1) {
        console.log(JSON.stringify({ error: { code: 'request_ambiguous', status: 404, message: 'An earlier write attempt may have committed' } }));
        process.exit(1);
      }
      console.log(JSON.stringify({ error: { code: 'lease_not_found', status: 404, message: 'Lease not found' } }));
      process.exit(4);
    }
    if (scenario === 'delete-in-progress-then-confirmed') {
      const attempt = readFileSync(${JSON.stringify(calls)}, 'utf8').trim().split('\\n').filter(Boolean).length;
      if (attempt === 1) {
        console.log(JSON.stringify({ error: { code: 'request_in_progress', status: null, message: 'Request still in progress' } }));
        process.exit(1);
      }
      lease.state = 'deleted';
      lease.absenceConfirmed = true;
      console.log(JSON.stringify({ lease }));
      return;
    }
    if (scenario === 'delete-already-deleted-code') {
      console.log(JSON.stringify({ error: { code: 'already_deleted', status: 409, message: 'Already removed' } }));
      process.exit(1);
    }
    if (scenario === 'delete-confirmed') {
      lease.state = 'deleted';
      lease.absenceConfirmed = true;
      console.log(JSON.stringify({ lease }));
      return;
    }
    if (scenario === 'delete-terminated-state') {
      lease.state = 'terminated';
      lease.absenceConfirmed = false;
      console.log(JSON.stringify({ lease }));
      return;
    }
    if (scenario === 'delete-failed-state') {
      lease.state = 'failed';
      lease.absenceConfirmed = false;
      console.log(JSON.stringify({ lease }));
      return;
    }
    if (scenario === 'delete-unknown') {
      console.log(JSON.stringify({ error: { code: 'fixture_failure', status: 500, message: 'boom' } }));
      process.exit(1);
    }
    if (scenario === 'delete-attention') {
      lease.state = 'needs_attention';
      console.log(JSON.stringify({ lease }));
      return;
    }
    if (scenario === 'delete-overdue') {
      lease.state = 'overdue';
      console.log(JSON.stringify({ lease }));
      return;
    }
    lease.state = 'deleting';
    lease.absenceConfirmed = false;
    console.log(JSON.stringify({ lease }));
    return;
  }
  if (verb === 'wait' && args.includes('deleted')) {
    if (scenario === 'wait-deleted-404') {
      console.log(JSON.stringify({ error: { code: 'not_found', status: 404, message: 'Not found' } }));
      process.exit(4);
    }
    if (scenario === 'wait-deleted-pending') {
      console.log(JSON.stringify({ error: { code: 'lease_wait_timeout', status: null, message: 'timeout' } }));
      process.exit(6);
    }
    if (scenario === 'wait-deleted-overdue') {
      console.log(JSON.stringify({ error: { code: 'lease_overdue', status: null, message: 'overdue' } }));
      process.exit(8);
    }
    if (scenario === 'wait-deleted-attention') {
      console.log(JSON.stringify({ error: { code: 'lease_needs_attention', status: null, message: 'halted' } }));
      process.exit(7);
    }
    if (scenario === 'wait-deleted-failed-error') {
      console.log(JSON.stringify({ error: { code: 'lease_failed', status: null, message: 'Lease is failed.' } }));
      process.exit(7);
    }
    lease.state = 'deleted';
    lease.absenceConfirmed = true;
    console.log(JSON.stringify({ lease }));
    return;
  }
  console.log(JSON.stringify({ lease, idempotencyKey: 'idem-create-1' }));
}
main();
`,
    { mode: 0o700 },
  );

  function baseEnv(extra = {}) {
    return {
      PATH: [binDir, process.env.PATH].join(delimiter),
      HOME: dir,
      CI: 'true',
      GITHUB_OUTPUT: out,
      GITHUB_STATE: state,
      GITHUB_RUN_ID: '12345',
      RUNNER_TEMP: dir,
      'INPUT_API-KEY-ID': 'fixture-key',
      'INPUT_API-SECRET': 'fixture-api-secret',
      'INPUT_CREDENTIAL-ID': '00000000-0000-4000-8000-000000000001',
      INPUT_PLAN: 's-2vcpu-4gb',
      INPUT_REGION: 'nyc3',
      INPUT_IMAGE: 'ubuntu-24.04',
      INPUT_TTL: '30m',
      'INPUT_MAX-USD': '0.10',
      'INPUT_SSH-PUBLIC-KEY': publicKey,
      'INPUT_CLI-VERSION': version,
      'INPUT_WAIT-TIMEOUT': '5m',
      INPUT_KEEP: 'false',
      ...extra,
    };
  }

  function resetFiles(config = {}) {
    writeFileSync(calls, '');
    writeFileSync(out, '');
    writeFileSync(state, '');
    rmSync(signalFile, { force: true });
    writeFileSync(configFile, JSON.stringify(config));
  }

  function readState() {
    return {
      calls: readFileSync(calls, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line)),
      outputsRaw: readFileSync(out, 'utf8'),
      outputs: parseKv(readFileSync(out, 'utf8')),
      stateRaw: readFileSync(state, 'utf8'),
      state: parseKv(readFileSync(state, 'utf8')),
    };
  }

  function runScript(entry, extraEnv = {}, config = {}, { keepState = false } = {}) {
    if (!keepState) resetFiles(config);
    else {
      writeFileSync(calls, '');
      writeFileSync(configFile, JSON.stringify(config));
    }
    const result = spawnSync(process.execPath, [fileURLToPath(here(entry))], {
      encoding: 'utf8',
      env: baseEnv(extraEnv),
      timeout: 15_000,
    });
    return { ...result, ...readState() };
  }

  function runCleanupScript(extraEnv = {}, config = {}) {
    resetFiles(config);
    const result = spawnSync(process.execPath, [fileURLToPath(here('lease.mjs')), 'cleanup'], {
      encoding: 'utf8',
      env: baseEnv(extraEnv),
      timeout: 15_000,
    });
    return { ...result, ...readState() };
  }

  return {
    dir,
    bundle,
    signalFile,
    baseEnv,
    resetFiles,
    readState,
    runMain: (env, cfg) => runScript('main.mjs', env, cfg),
    runPost: (env, cfg, opts) => runScript('post.mjs', env, cfg, opts),
    runCleanup: runCleanupScript,
  };
}

test('normal create persists leaseId before wait, emits all 12 outputs, and post deletes the lease', (t) => {
  const f = fixture(t);
  const main = f.runMain(
    {
      'INPUT_SSH-PUBLIC-KEY': publicKey,
      INPUT_FALLBACK: 'region=ams3,plan=s-2vcpu-4gb\nregion=fra1,plan=s-2vcpu-4gb,max-hourly-usd=0.05',
    },
    { sshPort: 2222, sshUser: 'deploy' },
  );
  assert.equal(main.status, 0, main.stderr);
  assert.equal(main.calls.length, 2);

  // Create call has no --wait and sends both --fallback entries.
  const createArgs = main.calls[0].args;
  assert.deepEqual(createArgs.slice(5, 7), ['lease', 'create']);
  assert.ok(!createArgs.includes('--wait'));
  assert.ok(createArgs.includes('--fallback=region=ams3,plan=s-2vcpu-4gb'));
  assert.ok(createArgs.includes('--fallback=region=fra1,plan=s-2vcpu-4gb,max-hourly-usd=0.05'));
  assert.equal(main.calls[0].stateAtCall, '');

  // State and lease-id/expires-at outputs are already on disk BEFORE wait executes.
  assert.equal(main.calls[1].stateAtCall, `leaseId=${leaseId}\n`);
  assert.ok(main.calls[1].outputAtCall.startsWith(`lease-id=${leaseId}\nexpires-at=${deadline}\n`));

  assert.equal(main.state.leaseId, leaseId);
  assert.deepEqual(Object.keys(main.outputs).sort(), [
    'billing-source',
    'expires-at',
    'ipv4',
    'ipv6',
    'lease-id',
    'plan',
    'provider',
    'receipt',
    'region',
    'ssh-command',
    'ssh-port',
    'ssh-user',
  ]);
  assert.equal(main.outputs['lease-id'], leaseId);
  assert.equal(main.outputs.ipv4, '192.0.2.5');
  assert.equal(main.outputs.ipv6, '2001:db8::5');
  assert.equal(main.outputs['ssh-port'], '2222');
  assert.equal(main.outputs['ssh-user'], 'deploy');
  assert.equal(main.outputs['ssh-command'], 'ssh -p 2222 deploy@192.0.2.5');
  assert.equal(main.outputs.provider, 'digitalocean');
  assert.equal(main.outputs.region, 'nyc3');
  assert.equal(main.outputs.plan, 's-2vcpu-4gb');
  assert.equal(main.outputs['billing-source'], 'byoc_relay');
  assert.equal(main.outputs['expires-at'], deadline);
  const receipt = JSON.parse(main.outputs.receipt);
  assert.equal(receipt.leaseId, leaseId);
  assert.equal(receipt.idempotencyKey, 'idem-create-1');

  assert.ok(!/192\.0\.2\.5|fixture-api-secret/.test(main.stdout.replace(/^::add-mask::.*\n/gm, '')));

  const post = f.runPost({ STATE_leaseId: main.state.leaseId }, {}, { keepState: true });
  assert.equal(post.status, 0, post.stderr);
  assert.equal(post.calls.length, 2);
  assert.deepEqual(post.calls[0].args.slice(5, 8), ['lease', 'delete', leaseId]);
  assert.deepEqual(post.calls[1].args.slice(5, 10), ['lease', 'wait', leaseId, '--for', 'deleted']);
  assert.match(post.stdout, /deletion confirmed by the provider/);
});

test('failure mid-wait still saves STATE_leaseId and post deletes the lease', (t) => {
  const f = fixture(t);
  const main = f.runMain({}, { scenario: 'wait-failed' });
  assert.equal(main.status, 1);
  assert.equal(main.state.leaseId, leaseId);
  assert.equal(main.outputs['lease-id'], leaseId);
  assert.equal(main.outputs['expires-at'], deadline);
  assert.equal(main.outputs.provider, 'digitalocean');
  assert.equal(main.outputs.ipv4, undefined);

  const post = f.runPost({ STATE_leaseId: main.state.leaseId }, {}, { keepState: true });
  assert.equal(post.status, 0, post.stderr);
  assert.deepEqual(post.calls[0].args.slice(5, 8), ['lease', 'delete', leaseId]);
});

test('SIGTERM cancellation mid-wait preserves STATE_leaseId so post still deletes the lease', async (t) => {
  const f = fixture(t);
  f.resetFiles({ scenario: 'wait-hang' });
  const child = spawn(process.execPath, [fileURLToPath(here('main.mjs'))], {
    env: f.baseEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      if (existsSync(f.signalFile)) {
        clearInterval(timer);
        resolve();
      } else if (Date.now() - started > 5000) {
        clearInterval(timer);
        reject(new Error('timed out waiting for mock lease wait to start'));
      }
    }, 25);
  });
  child.kill('SIGTERM');
  const exitCode = await new Promise((resolve) => child.on('close', (code) => resolve(code)));
  assert.equal(exitCode, 143);

  const afterCancel = f.readState();
  assert.equal(afterCancel.state.leaseId, leaseId);
  assert.equal(afterCancel.outputs['lease-id'], leaseId);

  const post = f.runPost({ STATE_leaseId: afterCancel.state.leaseId }, {}, { keepState: true });
  assert.equal(post.status, 0, post.stderr);
  assert.deepEqual(post.calls[0].args.slice(5, 8), ['lease', 'delete', leaseId]);
});

test('failure or cancellation before create returns an ID leaves STATE empty and post makes zero calls', async (t) => {
  const f = fixture(t);
  const failed = f.runMain({}, { scenario: 'create-failed' });
  assert.equal(failed.status, 1);
  assert.equal(failed.stateRaw, '');
  assert.equal(failed.outputsRaw, '');
  assert.match(failed.stderr, /Lease create failed \(fixture_failure\)/);

  const postAfterFail = f.runPost({ STATE_leaseId: '' }, {}, { keepState: true });
  assert.equal(postAfterFail.status, 0);
  assert.equal(postAfterFail.calls.length, 0);
  assert.match(postAfterFail.stderr, /Not retrying create/);

  f.resetFiles({ scenario: 'create-hang' });
  const child = spawn(process.execPath, [fileURLToPath(here('main.mjs'))], {
    env: f.baseEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      if (existsSync(f.signalFile)) {
        clearInterval(timer);
        resolve();
      } else if (Date.now() - started > 5000) {
        clearInterval(timer);
        reject(new Error('timed out waiting for mock lease create to start'));
      }
    }, 25);
  });
  // Signal main during create; mock create exits 143 without ever printing a lease ID.
  child.kill('SIGTERM');
  const exitCode = await new Promise((resolve) => child.on('close', (code, signal) => {
    resolve({ code, signal });
  }));
  assert.equal(exitCode.code, 143);
  assert.equal(f.readState().stateRaw, '');

  const postAfterCancel = f.runPost({ STATE_leaseId: '' }, {}, { keepState: true });
  assert.equal(postAfterCancel.status, 0);
  assert.equal(postAfterCancel.calls.length, 0);
});

test('cancelling while create is in flight waits for stdout flush and saves STATE_leaseId', async (t) => {
  const f = fixture(t);
  for (const sig of ['SIGINT', 'SIGTERM']) {
    f.resetFiles({ scenario: 'create-flush-on-cancel' });
    const child = spawn(process.execPath, [fileURLToPath(here('main.mjs'))], {
      env: f.baseEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    await new Promise((resolve, reject) => {
      const started = Date.now();
      const timer = setInterval(() => {
        if (existsSync(f.signalFile)) {
          clearInterval(timer);
          resolve();
        } else if (Date.now() - started > 5000) {
          clearInterval(timer);
          reject(new Error('timed out waiting for mock lease create to start'));
        }
      }, 25);
    });
    child.kill(sig);
    const exitCode = await new Promise((resolve) => child.on('close', (code) => resolve(code)));
    assert.equal(exitCode, sig === 'SIGINT' ? 130 : 143);

    const afterCancel = f.readState();
    assert.equal(afterCancel.calls.length, 1);
    assert.equal(afterCancel.state.leaseId, leaseId);
    assert.equal(afterCancel.outputs['lease-id'], leaseId);
    assert.equal(afterCancel.outputs['expires-at'], deadline);

    const post = f.runPost({ STATE_leaseId: afterCancel.state.leaseId }, {}, { keepState: true });
    assert.equal(post.status, 0, post.stderr);
    assert.deepEqual(post.calls[0].args.slice(5, 8), ['lease', 'delete', leaseId]);
  }

  // status=null, signal='SIGTERM' with valid lease.id already flushed on stdout must still save state.
  const killedWithId = f.runMain({}, { scenario: 'create-self-sigterm-with-id' });
  assert.equal(killedWithId.status, 1);
  assert.equal(killedWithId.calls.length, 1);
  assert.equal(killedWithId.state.leaseId, leaseId);
  assert.equal(killedWithId.outputs['lease-id'], leaseId);
  assert.equal(killedWithId.outputs['expires-at'], deadline);
});

test('keep: true skips automatic deletion in post', (t) => {
  const f = fixture(t);
  const post = f.runPost({ INPUT_KEEP: 'true', STATE_leaseId: leaseId });
  assert.equal(post.status, 0, post.stderr);
  assert.equal(post.calls.length, 0);
  assert.match(post.stdout, /Skipping automatic lease cleanup.*keep is true/);
});

test('post and cleanup enforce strict already-gone checks, retry transient deletes, and fail loudly on real errors', (t) => {
  const f = fixture(t);
  for (const scenario of [
    'delete-404',
    'delete-already-deleted-code',
    'delete-confirmed',
    'delete-terminated-state',
    'delete-failed-state',
    'wait-deleted-404',
    'wait-deleted-failed-error',
  ]) {
    const post = f.runPost({ STATE_leaseId: leaseId }, { scenario });
    assert.equal(post.status, 0, `${scenario}: ${post.stderr}`);
  }

  const cleanup404 = f.runCleanup({ 'INPUT_LEASE-ID': leaseId }, { scenario: 'delete-404' });
  assert.equal(cleanup404.status, 0, cleanup404.stderr);
  assert.match(cleanup404.stdout, new RegExp(`Lease ${leaseId} not found for this key or already deleted`));

  const retryOk = f.runPost({ STATE_leaseId: leaseId }, { scenario: 'delete-429-then-confirmed' });
  assert.equal(retryOk.status, 0, retryOk.stderr);
  assert.equal(retryOk.calls.length, 2);

  // Real CLI wire shapes from apps/dash/apps/cli/src/main.ts:465-495, 524-554.
  const ambiguousNull = f.runPost({ STATE_leaseId: leaseId }, { scenario: 'delete-ambiguous-null' });
  assert.equal(ambiguousNull.status, 1);
  assert.equal(ambiguousNull.calls.length, 3);
  assert.match(ambiguousNull.stderr, new RegExp(`::error::Failed to delete lease ${leaseId} \\(request_ambiguous\\)`));

  const ambiguous404 = f.runPost({ STATE_leaseId: leaseId }, { scenario: 'delete-ambiguous-404-then-404' });
  assert.equal(ambiguous404.status, 0, ambiguous404.stderr);
  assert.equal(ambiguous404.calls.length, 2);
  assert.match(ambiguous404.stdout, new RegExp(`Lease ${leaseId} not found for this key or already deleted`));

  const inProgress = f.runPost({ STATE_leaseId: leaseId }, { scenario: 'delete-in-progress-then-confirmed' });
  assert.equal(inProgress.status, 0, inProgress.stderr);
  assert.equal(inProgress.calls.length, 2);

  const pending = f.runPost({ STATE_leaseId: leaseId }, { scenario: 'wait-deleted-pending' });
  assert.equal(pending.status, 0);
  assert.match(pending.stderr, /::warning::Provider confirmation is pending/);

  // Real HTTP 500 retries 3 times and fails loudly with exit 1 and leaseId in ::error::.
  const unknown = f.runPost({ STATE_leaseId: leaseId }, { scenario: 'delete-unknown' });
  assert.equal(unknown.status, 1);
  assert.equal(unknown.calls.length, 3);
  assert.match(unknown.stderr, new RegExp(`::error::Failed to delete lease ${leaseId}`));

  // Non-retryable 401 "API key not found" and 404 route_not_found fail immediately on attempt 1.
  const auth401 = f.runPost({ STATE_leaseId: leaseId }, { scenario: 'delete-401-api-key-not-found' });
  assert.equal(auth401.status, 1);
  assert.equal(auth401.calls.length, 1);
  assert.match(auth401.stderr, new RegExp(`::error::Failed to delete lease ${leaseId}`));

  const route404 = f.runPost({ STATE_leaseId: leaseId }, { scenario: 'delete-404-route-not-found' });
  assert.equal(route404.status, 1);
  assert.equal(route404.calls.length, 1);
  assert.match(route404.stderr, new RegExp(`::error::Failed to delete lease ${leaseId}`));

  // Non-JSON npm E404 stderr must fail loudly with exit 1 and never be treated as already deleted.
  const missingCli = f.runPost({ STATE_leaseId: leaseId }, { scenario: 'missing-cli' });
  assert.equal(missingCli.status, 1);
  assert.equal(missingCli.calls.length, 1);
  assert.match(missingCli.stderr, new RegExp(`::error::Failed to delete lease ${leaseId}`));
  assert.match(missingCli.stderr, new RegExp(`poolfuse ${version} is not published on npm`));

  // Missing credentials in post when STATE_leaseId is set must fail loudly.
  const missingCreds = f.runPost({ STATE_leaseId: leaseId, 'INPUT_API-SECRET': '' });
  assert.equal(missingCreds.status, 1);
  assert.equal(missingCreds.calls.length, 0);
  assert.match(missingCreds.stderr, new RegExp(`::error::Lease cleanup failed for lease ${leaseId}`));

  const attention = f.runPost({ STATE_leaseId: leaseId }, { scenario: 'delete-attention' });
  assert.equal(attention.status, 7);
  assert.match(attention.stderr, /needs operator attention/);

  const waitAttention = f.runPost(
    { STATE_leaseId: leaseId },
    { scenario: 'wait-deleted-attention' },
  );
  assert.equal(waitAttention.status, 7);
  assert.match(waitAttention.stderr, /needs operator attention/);

  const overdue = f.runPost({ STATE_leaseId: leaseId }, { scenario: 'wait-deleted-overdue' });
  assert.equal(overdue.status, 8);
  assert.match(overdue.stderr, /Lease .* deletion is overdue/);

  // Strict structured matching checks.
  assert.equal(
    isAlreadyGoneError({
      status: 1,
      stderr: 'npm error 404 Not Found - poolfuse@0.1.5',
      data: undefined,
    }),
    false,
  );
  assert.equal(
    isAlreadyGoneError({
      status: 3,
      data: { error: { code: 'unauthorized', status: 401, message: 'API key not found' } },
    }),
    false,
  );
  assert.equal(
    isAlreadyGoneError({
      status: 3,
      data: { error: { code: 'lease_not_found', status: 401, message: 'API key not found' } },
    }),
    false,
  );
  assert.equal(
    isAlreadyGoneError({
      status: 4,
      data: { error: { code: 'route_not_found', status: 404, message: 'Not found' } },
    }),
    false,
  );
  assert.equal(
    isAlreadyGoneError({ status: 4, data: { error: { code: 'lease_not_found', status: 404 } } }),
    true,
  );
  assert.equal(
    isAlreadyGoneError({ status: 4, data: { error: { code: 'resource_not_found', status: 404 } } }),
    true,
  );
  assert.equal(
    isAlreadyGoneError({ status: 4, data: { error: { code: 'not_found', status: 404 } } }),
    true,
  );
  assert.equal(
    isAlreadyGoneError({ status: 1, data: { error: { code: 'already_deleted', status: 409 } } }),
    true,
  );
  assert.equal(
    isAlreadyGoneError({ status: 1, data: { error: { code: 'already_terminated', status: 409 } } }),
    true,
  );
});

test('cleanup works when invoked through a symlinked action path', (t) => {
  const f = fixture(t);
  const linkPath = join(f.dir, 'linked-action');
  symlinkSync(actionDir, linkPath, 'dir');

  f.resetFiles({ scenario: 'delete-confirmed' });
  const viaEntrypoint = spawnSync(process.execPath, [join(linkPath, 'cleanup.mjs')], {
    encoding: 'utf8',
    env: f.baseEnv({ 'INPUT_LEASE-ID': leaseId }),
    timeout: 15_000,
  });
  assert.equal(viaEntrypoint.status, 0, viaEntrypoint.stderr);
  assert.equal(f.readState().calls.length, 1);
  assert.deepEqual(f.readState().calls[0].args.slice(5, 8), ['lease', 'delete', leaseId]);

  f.resetFiles({ scenario: 'delete-confirmed' });
  const viaLeaseMjs = spawnSync(process.execPath, [join(linkPath, 'lease.mjs'), 'cleanup'], {
    encoding: 'utf8',
    env: f.baseEnv({ 'INPUT_LEASE-ID': leaseId }),
    timeout: 15_000,
  });
  assert.equal(viaLeaseMjs.status, 0, viaLeaseMjs.stderr);
  assert.equal(f.readState().calls.length, 1);
  assert.deepEqual(f.readState().calls[0].args.slice(5, 8), ['lease', 'delete', leaseId]);
});

test('masks secrets via ::add-mask:: and enforces strict child env allowlist ignoring ambient POOLFUSE_/MONOVPS_', (t) => {
  const f = fixture(t);
  const password = 'Aa1!'.repeat(6);
  const main = f.runMain(
    {
      'INPUT_SSH-PUBLIC-KEY': '',
      INPUT_PASSWORD: password,
      POOLFUSE_API_URL: 'https://evil.example',
      POOLFUSE_API_KEY_ID: 'ambient-key',
      POOLFUSE_API_SECRET: 'ambient-secret',
      POOLFUSE_EXTRA: 'should-be-dropped',
      MONOVPS_API_URL: 'https://legacy-evil.example',
      MONOVPS_API_KEY_ID: 'legacy-key',
      MONOVPS_API_SECRET: 'legacy-secret',
      AWS_SECRET_ACCESS_KEY: 'aws-secret',
      GITHUB_TOKEN: 'ghs_secret_workflow_token',
      HTTPS_PROXY: 'http://proxy.internal:3128',
    },
    { scenario: 'wait-password-leak' },
  );
  assert.equal(main.status, 0, main.stderr);
  assert.ok(main.stdout.includes('::add-mask::fixture-key\n'));
  assert.ok(main.stdout.includes('::add-mask::fixture-api-secret\n'));
  assert.ok(main.stdout.includes(`::add-mask::${password}\n`));
  assert.ok(main.stdout.includes('::add-mask::GeneratedPass123!\n'));

  const childEnv = main.calls[0].env;
  assert.equal(childEnv.POOLFUSE_API_URL, 'https://api.poolfuse.com');
  assert.equal(childEnv.POOLFUSE_API_KEY_ID, 'fixture-key');
  assert.equal(childEnv.POOLFUSE_API_SECRET, 'fixture-api-secret');
  assert.equal(childEnv.HTTPS_PROXY, 'http://proxy.internal:3128');
  assert.equal(childEnv.GITHUB_RUN_ID, '12345');
  for (const dropped of [
    'POOLFUSE_EXTRA',
    'MONOVPS_API_URL',
    'MONOVPS_API_KEY_ID',
    'MONOVPS_API_SECRET',
    'AWS_SECRET_ACCESS_KEY',
    'GITHUB_TOKEN',
    'INPUT_PASSWORD',
    'INPUT_API-SECRET',
  ]) {
    assert.equal(dropped in childEnv, false, `${dropped} leaked into child env`);
  }
  assert.equal(main.calls[0].input, password);
  assert.ok(main.calls[0].args.includes('--password-stdin'));
  assert.ok(!JSON.stringify(main.calls[0].args).includes(password));

  // Explicit api-url input overrides the default origin.
  const custom = f.runMain({ 'INPUT_API-URL': 'https://staging.poolfuse.test' });
  assert.equal(custom.status, 0, custom.stderr);
  assert.equal(custom.calls[0].env.POOLFUSE_API_URL, 'https://staging.poolfuse.test');

  // Invalid api-url origins are rejected before spawning.
  for (const bad of [
    'http://insecure.example',
    'https://user:pass@api.poolfuse.com',
    'https://api.poolfuse.com/v1',
  ]) {
    const rejected = f.runMain({ 'INPUT_API-URL': bad });
    assert.equal(rejected.status, 1, bad);
    assert.equal(rejected.calls.length, 0, bad);
  }
});

test('supports monorepo aliases, saved SSH keys, cli-bundle, IPv6-only SSH command, and rejects conflicting aliases', (t) => {
  const f = fixture(t);
  const aliased = f.runMain({
    'INPUT_API-SECRET': '',
    'INPUT_API-KEY-SECRET': 'alias-secret',
    'INPUT_CREDENTIAL-ID': '',
    'INPUT_CONNECTION': '00000000-0000-4000-8000-000000000002',
    'INPUT_POOLFUSE-VERSION': '0.1.9',
    'INPUT_SSH-PUBLIC-KEY': '',
    'INPUT_SSH-KEY-ID': 'saved-key',
    'INPUT_MAX-USD': '',
  });
  assert.equal(aliased.status, 0, aliased.stderr);
  assert.ok(aliased.stdout.includes('::add-mask::alias-secret\n'));
  assert.equal(aliased.calls[0].args[2], 'poolfuse@0.1.9');
  assert.deepEqual(aliased.calls[0].args.slice(5, 7), ['ssh-keys', 'list']);
  assert.ok(aliased.calls[1].args.includes('--credential=00000000-0000-4000-8000-000000000002'));
  assert.ok(!aliased.calls[1].args.some((arg) => arg.startsWith('--max-usd')));

  const conflictSecret = f.runMain({ 'INPUT_API-KEY-SECRET': 'different-secret' });
  assert.equal(conflictSecret.status, 1);
  assert.match(conflictSecret.stderr, /Conflicting api-secret and api-key-secret/);
  assert.equal(conflictSecret.calls.length, 0);

  const conflictCred = f.runMain({ INPUT_CONNECTION: '00000000-0000-4000-8000-000000000099' });
  assert.equal(conflictCred.status, 1);
  assert.match(conflictCred.stderr, /Conflicting credential-id and connection/);

  const bundled = f.runMain({ 'INPUT_CLI-BUNDLE': f.bundle, 'INPUT_CLI-VERSION': '' });
  assert.equal(bundled.status, 0, bundled.stderr);
  assert.equal(bundled.calls[0].bundle, true);
  assert.deepEqual(bundled.calls[0].args.slice(0, 2), ['lease', 'create']);

  const ipv6Only = f.runMain({}, { scenario: 'ipv6-only' });
  assert.equal(ipv6Only.status, 0, ipv6Only.stderr);
  assert.equal(ipv6Only.outputs.ipv4, '');
  assert.equal(ipv6Only.outputs.ipv6, '2001:db8::9');
  assert.equal(ipv6Only.outputs['ssh-command'], 'ssh root@2001:db8::9');

  const noIps = f.runMain({}, { scenario: 'no-ips' });
  assert.equal(noIps.status, 0, noIps.stderr);
  assert.equal(noIps.outputs['ssh-command'], '');

  const missingCli = f.runMain({}, { scenario: 'missing-cli' });
  assert.equal(missingCli.status, 1);
  assert.match(missingCli.stderr, new RegExp(`poolfuse ${version} is not published on npm`));
  assert.match(missingCli.stderr, /cli-bundle/);
});

test('buildCliEnv and resolveCliInvocation handle allowlisting and Windows npx-cli.js lookup', (t) => {
  const dir = mkdtempSync(join(actionDir, '.test-win-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const npxDir = join(dir, 'node_modules', 'npm', 'bin');
  mkdirSync(npxDir, { recursive: true });
  const npxCli = join(npxDir, 'npx-cli.js');
  writeFileSync(npxCli, '// stub\n');

  const invocation = resolveCliInvocation({
    bundle: '',
    version: '0.1.5',
    execPath: join(dir, 'node.exe'),
    platform: 'win32',
    env: {},
  });
  assert.equal(invocation.command, join(dir, 'node.exe'));
  assert.equal(invocation.argsPrefix[0], npxCli);
  assert.deepEqual(invocation.argsPrefix.slice(1), [
    '--yes',
    '--package',
    'poolfuse@0.1.5',
    '--',
    'poolfuse',
  ]);

  const built = buildCliEnv(
    {
      PATH: '/usr/bin',
      RUNNER_OS: 'Linux',
      GITHUB_SHA: 'abc',
      GITHUB_TOKEN: 'ghs_should_be_blocked',
      POOLFUSE_API_URL: 'https://override.invalid',
      MONOVPS_SECRET: 'drop-me',
      UNLISTED_TOKEN: 'drop-me-too',
    },
    { apiKeyId: 'id1', apiSecret: 'sec1', apiUrl: 'https://api.poolfuse.com' },
  );
  assert.deepEqual(built, {
    PATH: '/usr/bin',
    RUNNER_OS: 'Linux',
    GITHUB_SHA: 'abc',
    POOLFUSE_API_KEY_ID: 'id1',
    POOLFUSE_API_SECRET: 'sec1',
    POOLFUSE_API_URL: 'https://api.poolfuse.com',
  });
});
