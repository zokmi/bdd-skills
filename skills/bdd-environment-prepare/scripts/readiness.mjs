import { cpus } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';

function counters() {
  let idle = 0, total = 0;
  for (const { times } of cpus()) {
    idle += times.idle;
    total += times.user + times.nice + times.sys + times.idle + times.irq;
  }
  return { idle, total };
}

export async function waitForCpu(limit, budget, read = counters, pause = sleep, now = Date.now) {
  if (!limit) return { cpuWaitMs: 0, cpuSamples: [] };
  const begin = now();
  const cpuSamples = [];
  let previous = read();
  while (now() - begin < budget) {
    await pause(Math.min(1000, budget - (now() - begin)));
    const current = read();
    const delta = current.total - previous.total;
    const load = 100 * (1 - (current.idle - previous.idle) / delta);
    previous = current;
    if (delta > 0 && load >= 0 && load < limit) cpuSamples.push(Math.round(load * 10) / 10);
    else cpuSamples.length = 0;
    if (cpuSamples.length === 3 && now() - begin <= budget) return { cpuWaitMs: now() - begin, cpuSamples };
  }
  throw new Error('CPU wait timeout before launch (limit ' + limit + '%)');
}

// Track milestones only. Never persist or print raw application logs.
export function readiness(start, baseMs, maximumMs) {
  const hard = start + maximumMs;
  const state = { phase: 'starting', deadline: start + baseMs };
  const advance = (phase, until) => {
    state.phase = phase;
    state.deadline = Math.min(hard, Math.max(state.deadline, until));
  };
  return {
    state,
    log(line, now) {
      if (state.failure || now >= state.deadline) return;
      if (/An unhandled exception occurred|EADDRINUSE|npm (?:ERR!|error) code /i.test(line)) {
        state.failure = 'Startup failed during ' + state.phase;
      } else if (/Application bundle generation failed|Failed to compile/i.test(line)) {
        state.failure = 'Build failed';
      } else if (state.phase === 'starting' && /(?:^|\s)Building\.\.\.|Generating browser application bundles/i.test(line)) {
        state.buildStartMs = now - start;
        advance('compiling', now + 2 * baseMs);
      }
      if (/Local:\s+https?:\/\//.test(line)) state.serverUrlMs ??= now - start;
      const match = line.match(/Application bundle generation complete\.\s*\[([\d.]+) seconds\]/);
      if (match && state.buildMs === undefined) {
        state.buildEndMs = now - start;
        state.buildMs = Math.round(Number(match[1]) * 1000);
        if (state.phase !== 'checking') advance('compiled', now + 60000);
      }
    },
    http(now) {
      if (state.phase !== 'checking' && now < state.deadline) advance('checking', now + 45000);
    },
    remaining(now) {
      if (state.failure) throw new Error(state.failure);
      if (now >= state.deadline) throw new Error('Timeout during ' + state.phase +
        (state.health ? ' (health: ' + state.health + ')' : ''));
      return Math.ceil(state.deadline - now);
    },
    container({ Running, Health }) {
      if (!Running) throw new Error('Container exited before readiness');
      state.health = Health?.Status ?? 'none';
      return ['none', 'healthy'].includes(state.health);
    },
  };
}
