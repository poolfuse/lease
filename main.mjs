import { runMain } from './lease.mjs';

try {
  await runMain();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
