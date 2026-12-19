import { connect } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';

export function listening(host, port, timeout = 2000) {
  return new Promise((done, fail) => {
    const socket = connect({ host, port });
    socket.once('connect', () => { socket.destroy(); done(true); });
    socket.once('error', error => error.code === 'ECONNREFUSED' ? done(false) : fail(error));
    socket.setTimeout(timeout, () => socket.destroy(new Error('Port check timed out')));
  });
}

export async function checkPort(host, port, verified, waitMs) {
  if (!await listening(host, port)) return { occupied: false, portWaitMs: 0 };
  if (verified) return { occupied: true, portWaitMs: 0 };

  // Only a refused connection proves the previous listener is gone.
  const start = performance.now();
  const remaining = () => Math.ceil(waitMs - (performance.now() - start));
  while (remaining() > 0) {
    await sleep(Math.min(250, remaining()));
    const budget = remaining();
    if (budget <= 0) break;
    if (!await listening(host, port, Math.min(2000, budget))) {
      return { occupied: false, portWaitMs: Math.round(performance.now() - start) };
    }
  }
  throw new Error('Occupied endpoint after ' + waitMs + ' ms: verify owner, version and routing before --verified');
}
