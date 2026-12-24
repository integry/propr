// Fixed lifecycle workload, not a coding agent, model CLI, or task success report.
// Deliberately never read stdin/files, start subprocesses, or open a socket.
const { PROPR_STAGING_FIXTURE_ENABLE: enabled, PROPR_STAGING_FIXTURE_REPO: repo,
  PROPR_STAGING_FIXTURE_RUN: run } = process.env;
const operations = ['complete', 'hold'];
const op = process.argv[2];
if (enabled !== '1' || repo !== 'integry/propr-test' || typeof run !== 'string' ||
    run.length !== 43 || !/^runner-e2e-[a-f0-9]{32}$/.test(run) ||
    process.argv.length !== 3 || !operations.includes(op)) {
  process.exitCode = 64;
} else if (op === 'complete') {
  process.stdout.write(`runner-staging-fixture complete ${run}\n`);
} else {
  // Outlast stock runner grace + lease, but never leave a successful orphan.
  const deadline = setTimeout(() => { process.exitCode = 75; }, 480_000);
  function stop(code) {
    clearTimeout(deadline);
    process.removeAllListeners('SIGINT');
    process.removeAllListeners('SIGTERM');
    process.exitCode = code;
  }
  process.once('SIGINT', () => stop(130));
  process.once('SIGTERM', () => stop(143));
  process.stdout.write(`runner-staging-fixture holding ${run}\n`);
}
