export const modes = ['native', 'podman', 'docker'];

// A failed launch may have side effects. Only advance past unavailable candidates.
export function selectMode(request, verified, available) {
  if (request !== 'auto' && !modes.includes(request)) throw new Error('Invalid startup mode');
  if (verified) {
    if (![...modes, 'external'].includes(verified) || (request !== 'auto' && request !== verified)) {
      throw new Error('Existing service conflicts with requested mode');
    }
    return { mode: verified, ownership: 'borrowed', skipped: [] };
  }
  const skipped = [];
  for (const mode of request === 'auto' ? modes : [request]) {
    const reason = available(mode);
    if (!reason) return { mode, ownership: 'owned', skipped };
    skipped.push({ mode, reason });
  }
  throw new Error(skipped.map(({ mode, reason }) => mode + ': ' + reason).join(', '));
}
