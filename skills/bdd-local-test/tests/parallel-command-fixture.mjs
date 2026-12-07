// Exercise the command's real parser, files, Git queries and output without
// starting a second Node runtime. CLI transport tests use actual processes.
export function runParallelCommand(t, command, args, trace) {
  let stdout = '', stderr = '';
  const previousTrace = process.env.GIT_TRACE2_EVENT;
  const log = t.mock.method(console, 'log', value => { stdout += value + '\n'; });
  const error = t.mock.method(console, 'error', value => { stderr += value + '\n'; });
  try {
    if (trace) process.env.GIT_TRACE2_EVENT = trace;
    const status = command(args);
    return { status, stdout, stderr };
  } finally {
    if (trace) {
      if (previousTrace === undefined) delete process.env.GIT_TRACE2_EVENT;
      else process.env.GIT_TRACE2_EVENT = previousTrace;
    }
    error.mock.restore();
    log.mock.restore();
  }
}
