import { runCleanup } from './lease.mjs';

try {
  await runCleanup();
} catch (error) {
  const leaseId = (process.env['INPUT_LEASE-ID'] ?? '').trim();
  const suffix = /^l[a-f0-9]{31}$/.test(leaseId) ? ` for lease ${leaseId}` : '';
  console.error(
    `::error::Lease cleanup failed${suffix}: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exitCode = 1;
}
