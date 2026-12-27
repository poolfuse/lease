import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const runner = fileURLToPath(new URL('./profile/profile.mjs', import.meta.url));
const guest = fileURLToPath(new URL('./profile/guest-profile.sh', import.meta.url));

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'monovps-profile-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function runProfile(t, scenario, options = {}) {
  const dir = fixture(t);
  const calls = join(dir, 'calls');
  const report = join(dir, 'summary');
  const reportPath =
    options.reportPath ?? (options.report ? join(dir, 'profile-report.json') : undefined);
  const knownHosts = join(dir, 'known hosts');
  for (const path of [knownHosts, join(dir, 'identity'), join(dir, 'workload.sh')]) {
    writeFileSync(path, 'test fixture\n');
  }
  writeFileSync(
    join(dir, 'ssh'),
    `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const command = args.at(-1);
const scenario = process.env.TEST_SCENARIO;
fs.appendFileSync(process.env.TEST_CALLS, JSON.stringify(args) + '\\n');
if (command.includes('cloud-init status --wait')) {
  if (scenario === 'readiness-fails') process.exit(255);
  process.stdout.write('cloud-init');
} else if (command.startsWith('mktemp -d')) {
  console.log(scenario === 'invalid-path' ? '/tmp/unrelated' : '/tmp/monovps-job.test123456');
} else if (command.startsWith('umask')) {
  if (!fs.readFileSync(0, 'utf8')) process.exit(1);
} else if (command.includes('bash ./guest-profile.sh')) {
  console.log('workload stdout');
  process.exitCode = scenario === 'workload-fails' ? 255 : 0;
} else if (command.startsWith('cat /tmp/monovps-job.')) {
  if (scenario === 'missing-report') process.exit(1);
  if (scenario === 'invalid-telemetry') {
    console.log(JSON.stringify({version:2}));
  } else if (scenario === 'elapsed-only') {
    console.log(JSON.stringify({version:1, elapsedMs:31000, exitCode:0, cpuUsageUs:null, memoryPeakBytes:null, oomKills:null, cpuPressureUs:null, memoryPressureUs:null, ioPressureUs:null, onlineCpus:4, memoryTotalBytes:4000000000, source:'elapsed-only'}));
  } else if (scenario === 'partial-telemetry') {
    console.log(JSON.stringify({version:1, elapsedMs:31000, exitCode:0, cpuUsageUs:31000000, memoryPeakBytes:null, oomKills:0, cpuPressureUs:null, memoryPressureUs:0, ioPressureUs:null, onlineCpus:4, memoryTotalBytes:4000000000, source:'cgroup-v2'}));
  } else {
    console.log(JSON.stringify({version:1, elapsedMs:31000, exitCode:scenario === 'workload-fails' ? 255 : 0, cpuUsageUs:31000000, memoryPeakBytes:500000000, oomKills:0, cpuPressureUs:0, memoryPressureUs:0, ioPressureUs:0, onlineCpus:4, memoryTotalBytes:4000000000, source:'cgroup-v2'}));
  }
} else if (!command.startsWith('rm -rf -- /tmp/monovps-job.')) process.exit(2);
`,
    { mode: 0o700 },
  );
  const env = {
    ...process.env,
    PATH: dir + delimiter + process.env.PATH,
    INPUT_HOST: '192.0.2.8',
    INPUT_USER: 'root',
    INPUT_SSH_KEY: join(dir, 'identity'),
    INPUT_KNOWN_HOSTS: knownHosts,
    INPUT_WORKLOAD_SCRIPT: join(dir, 'workload.sh'),
    GITHUB_ACTION_PATH: new URL('./profile/', import.meta.url).pathname,
    GITHUB_STEP_SUMMARY: report,
    TEST_CALLS: calls,
    TEST_SCENARIO: scenario,
    ...(reportPath ? { INPUT_REPORT_FILE: reportPath } : {}),
    ...(options.env ?? {}),
  };
  const result = spawnSync(process.execPath, [runner], { env, encoding: 'utf8', timeout: 10000 });
  return {
    ...result,
    knownHosts,
    reportPath,
    report:
      reportPath && existsSync(reportPath) ? JSON.parse(readFileSync(reportPath, 'utf8')) : null,
    summary: existsSync(report) ? readFileSync(report, 'utf8') : '',
    calls: existsSync(calls)
      ? readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)
      : [],
  };
}

test('profiles one workload with pinned host trust and summarizes observed headroom', (t) => {
  const result = runProfile(t, 'success');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /workload stdout/);
  assert.match(result.summary, /Guest readiness: cloud-init completed/);
  assert.match(result.summary, /compare a smaller RAM configuration on representative repeats/);
  assert.match(result.summary, /Average CPU load: 1\.00 cores/);
  for (const args of result.calls) {
    assert.deepEqual(args.slice(0, 2), ['-F', '/dev/null']);
    assert.ok(args.includes('StrictHostKeyChecking=yes'));
    assert.ok(args.includes(`UserKnownHostsFile="${result.knownHosts}"`));
  }
  assert.equal(
    result.calls.filter((args) => args.at(-1).includes('bash ./guest-profile.sh')).length,
    1,
  );
  assert.match(result.calls.at(-1).at(-1), /^rm -rf -- \/tmp\/monovps-job\./);
});

test('preserves a failed workload and treats missing telemetry as a partial success report', (t) => {
  const failed = runProfile(t, 'workload-fails');
  assert.equal(failed.status, 255);
  assert.match(failed.summary, /Workload exit code: 255/);
  assert.doesNotMatch(failed.summary, /compare a smaller RAM/);
  const partial = runProfile(t, 'missing-report');
  assert.equal(partial.status, 0);
  assert.match(partial.summary, /Telemetry: unavailable/);
  assert.doesNotMatch(partial.summary, /Peak memory:/);
});

test('leaves the workload untouched when readiness or the remote directory fails', (t) => {
  const failed = runProfile(t, 'readiness-fails');
  assert.equal(failed.status, 1);
  assert.match(failed.summary, /Guest readiness: failed or unavailable/);
  assert.equal(failed.calls.length, 1);
  const invalid = runProfile(t, 'invalid-path');
  assert.equal(invalid.status, 1);
  assert.equal(invalid.calls.length, 2);
});

test('uses elapsed-only if the scope probe fails and never retries after submission', (t) => {
  const dir = fixture(t);
  const workload = join(dir, 'workload.sh');
  const report = join(dir, 'profile.json');
  const executed = join(dir, 'executed');
  writeFileSync(workload, 'printf "run\\n" >> "$TEST_EXECUTED"\nexit 7\n');
  const env = { ...process.env, PATH: dir + delimiter + process.env.PATH, TEST_EXECUTED: executed };
  const invoke = (systemd) => {
    writeFileSync(join(dir, 'systemd-run'), systemd, { mode: 0o700 });
    return spawnSync('bash', [guest, workload, report], { env, encoding: 'utf8', timeout: 5000 });
  };
  const fallback = invoke('#!/bin/sh\nexit 1\n');
  assert.equal(fallback.status, 7);
  assert.equal(readFileSync(executed, 'utf8'), 'run\n');
  const data = JSON.parse(readFileSync(report, 'utf8'));
  assert.equal(data.source, 'elapsed-only');
  assert.equal(data.cpuUsageUs, null);
  assert.equal(data.exitCode, 7);

  rmSync(executed);
  const interrupted = invoke(
    '#!/bin/sh\nfor last do :; done\n[ "$last" = true ] && exit 0\nexit 125\n',
  );
  assert.equal(interrupted.status, 125);
  assert.equal(existsSync(executed), false);
  assert.equal(JSON.parse(readFileSync(report, 'utf8')).exitCode, null);
});

test('writes an opt-in versioned report with validated context and structured metrics', (t) => {
  const leaseId = `l${'a'.repeat(31)}`;
  const result = runProfile(t, 'success', {
    report: true,
    env: {
      INPUT_LEASE_ID: leaseId,
      INPUT_PLAN: 'cx23',
      INPUT_IMAGE: 'debian-13',
      INPUT_REGION: 'fsn1',
      INPUT_WORKLOAD_REVISION: 'rev-abc123',
    },
  });
  assert.equal(result.status, 0, result.stderr);
  const { report } = result;
  assert.equal(report.schema, 'monovps.lease-profile');
  assert.equal(report.version, 1);
  assert.deepEqual(report.metadata, {
    leaseId,
    plan: 'cx23',
    image: 'debian-13',
    region: 'fsn1',
    workloadRevision: 'rev-abc123',
  });
  assert.equal(report.readiness.status, 'cloud-init-completed');
  assert.ok(Number.isSafeInteger(report.readiness.observedMs));
  assert.ok(report.readiness.observedMs >= 0);
  assert.deepEqual(report.workload, {
    status: 'succeeded',
    exitCode: 0,
    durationMs: 31000,
    durationObserved: true,
    transportExitCode: 0,
  });
  assert.deepEqual(report.telemetry, {
    status: 'complete',
    source: 'cgroup-v2',
    complete: true,
    observedMetrics: 6,
    expectedMetrics: 6,
    missingMetrics: [],
    metrics: {
      cpu: { usageUs: 31000000, pressureSomeTotalUs: 0 },
      memory: { peakBytes: 500000000, oomKills: 0, pressureSomeTotalUs: 0 },
      io: { pressureSomeTotalUs: 0 },
      capacity: { onlineCpus: 4, memoryTotalBytes: 4000000000 },
    },
  });
  assert.deepEqual(report.failures, []);
  const serialized = JSON.stringify(report);
  for (const value of ['192.0.2.8', 'root', 'identity', 'known hosts', result.knownHosts])
    assert.equal(serialized.includes(value), false);
});

test('does not write a report unless report-file is provided', (t) => {
  const result = runProfile(t, 'success');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.reportPath, undefined);
  assert.equal(result.report, null);
});

test('records failed and unconfirmed workloads without inventing telemetry', (t) => {
  const failed = runProfile(t, 'workload-fails', { report: true });
  assert.equal(failed.status, 255);
  assert.deepEqual(failed.report.workload, {
    status: 'failed',
    exitCode: 255,
    durationMs: 31000,
    durationObserved: true,
    transportExitCode: 255,
  });
  assert.equal(failed.report.telemetry.status, 'complete');
  assert.deepEqual(failed.report.failures, []);

  const missing = runProfile(t, 'missing-report', { report: true });
  assert.equal(missing.status, 0);
  assert.deepEqual(missing.report.workload, {
    status: 'unknown',
    exitCode: null,
    durationMs: null,
    durationObserved: false,
    transportExitCode: 0,
  });
  assert.equal(missing.report.telemetry.status, 'unavailable');
  assert.equal(missing.report.telemetry.source, null);
  assert.equal(missing.report.telemetry.complete, false);
  assert.equal(missing.report.telemetry.observedMetrics, 0);
  assert.deepEqual(missing.report.telemetry.missingMetrics, [
    'cpu.usageUs',
    'cpu.pressureSomeTotalUs',
    'memory.peakBytes',
    'memory.oomKills',
    'memory.pressureSomeTotalUs',
    'io.pressureSomeTotalUs',
  ]);
  assert.deepEqual(missing.report.telemetry.metrics, {
    cpu: { usageUs: null, pressureSomeTotalUs: null },
    memory: { peakBytes: null, oomKills: null, pressureSomeTotalUs: null },
    io: { pressureSomeTotalUs: null },
    capacity: { onlineCpus: null, memoryTotalBytes: null },
  });
  assert.deepEqual(missing.report.failures, ['telemetry-unavailable']);
});

test('distinguishes invalid, elapsed-only and partial telemetry', (t) => {
  const invalid = runProfile(t, 'invalid-telemetry', { report: true });
  assert.equal(invalid.report.telemetry.status, 'unavailable');
  assert.equal(invalid.report.workload.status, 'unknown');
  assert.deepEqual(invalid.report.failures, ['telemetry-invalid']);

  const elapsed = runProfile(t, 'elapsed-only', { report: true });
  assert.equal(elapsed.report.workload.status, 'succeeded');
  assert.equal(elapsed.report.telemetry.status, 'unavailable');
  assert.equal(elapsed.report.telemetry.source, 'elapsed-only');
  assert.equal(elapsed.report.telemetry.metrics.capacity.onlineCpus, 4);
  assert.deepEqual(elapsed.report.failures, []);

  const partial = runProfile(t, 'partial-telemetry', { report: true });
  assert.equal(partial.report.telemetry.status, 'partial');
  assert.equal(partial.report.telemetry.complete, false);
  assert.equal(partial.report.telemetry.observedMetrics, 3);
  assert.deepEqual(partial.report.telemetry.missingMetrics, [
    'cpu.pressureSomeTotalUs',
    'memory.peakBytes',
    'io.pressureSomeTotalUs',
  ]);
});

test('records readiness and remote-directory failures as not-run', (t) => {
  const readiness = runProfile(t, 'readiness-fails', { report: true });
  assert.equal(readiness.status, 1);
  assert.equal(readiness.report.readiness.status, 'failed');
  assert.equal(readiness.report.workload.status, 'not-run');
  assert.equal(readiness.report.workload.exitCode, null);
  assert.equal(readiness.report.workload.transportExitCode, null);
  assert.equal(readiness.report.telemetry.status, 'unavailable');
  assert.deepEqual(readiness.report.failures, ['readiness-failed']);
  assert.equal(readiness.calls.length, 1);

  const directory = runProfile(t, 'invalid-path', { report: true });
  assert.equal(directory.status, 1);
  assert.equal(directory.report.readiness.status, 'cloud-init-completed');
  assert.equal(directory.report.workload.status, 'not-run');
  assert.deepEqual(directory.report.failures, ['remote-directory-failed']);
  assert.equal(directory.calls.length, 2);
});

test('validates optional context before SSH', (t) => {
  const result = runProfile(t, 'success', {
    report: true,
    env: { INPUT_LEASE_ID: 'not-a-lease' },
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /lease-id is invalid/);
  assert.equal(result.calls.length, 0);
  assert.equal(result.report, null);
});

test('a report write failure does not replace the workload exit code', (t) => {
  const unwritable = join(fixture(t), 'missing', 'report.json');
  const failed = runProfile(t, 'workload-fails', { reportPath: unwritable });
  assert.equal(failed.status, 255);
  assert.match(failed.stderr, /Could not write report file/);
  assert.equal(failed.report, null);

  const succeeded = runProfile(t, 'success', { reportPath: unwritable });
  assert.equal(succeeded.status, 0);
  assert.match(succeeded.stderr, /Could not write report file/);
});
