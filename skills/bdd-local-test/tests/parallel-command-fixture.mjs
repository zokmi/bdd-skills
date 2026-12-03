// Exercise the command's real parser, files, Git queries and output without
// starting a second Node runtime. CLI transport tests use actual processes.
export function runParallelCommand(t, command, args) {
  let stdout = '', stderr = '';
  const log = t.mock.method(console, 'log', value => { stdout += value + '\n'; });
  const error = t.mock.method(console, 'error', value => { stderr += value + '\n'; });
  try {
    const status = command(args);
    return { status, stdout, stderr };
  } finally {
    error.mock.restore();
    log.mock.restore();
  }
}
