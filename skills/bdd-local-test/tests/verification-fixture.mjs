import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { verificationCommand } from '../scripts/lib/verification.mjs';

export const cli = fileURLToPath(new URL('../scripts/bdd.mjs', import.meta.url));

export function localVerification(t, repo, output, trace) {
  return async (code, ...options) => {
    const cwd = process.cwd();
    const previousTrace = process.env.GIT_TRACE2_EVENT;
    const log = t.mock.method(console, 'log', () => {});
    try {
      process.chdir(repo);
      if (trace) process.env.GIT_TRACE2_EVENT = trace;
      assert.equal(await verificationCommand(['--dir', output, ...options]), code);
      assert.equal(log.mock.callCount(), 1);
      return JSON.parse(log.mock.calls[0].arguments[0]);
    } finally {
      if (trace) {
        if (previousTrace === undefined) delete process.env.GIT_TRACE2_EVENT;
        else process.env.GIT_TRACE2_EVENT = previousTrace;
      }
      process.chdir(cwd);
      log.mock.restore();
    }
  };
}

function removeDirectory(dir) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
}

function gitIn(repo, ...args) {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

let seed;
after(() => { if (seed) removeDirectory(seed.repo); });

function repositorySeed() {
  if (seed) return seed;
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-verify-seed-'));
  try {
    // Every case copies this repo. Skip Git's unused sample hooks and template files.
    gitIn(repo, 'init', '-q', '--template=', '-b', 'main');
    // Every copy has the fixture identity and runs GC only when its test requests it.
    fs.appendFileSync(path.join(repo, '.git', 'config'), [
      '[user]', '\tname = fixture', '\temail = fixture@example.invalid',
      '[commit]', '\tgpgsign = false', '[maintenance]', '\tauto = false', '',
    ].join('\n'));
    fs.writeFileSync(path.join(repo, 'readme'), 'base\n');
    gitIn(repo, 'add', '.');
    gitIn(repo, 'commit', '-qm', 'base');
    seed = { repo, base: gitIn(repo, 'rev-parse', 'HEAD') };
    return seed;
  } catch (error) {
    removeDirectory(repo);
    throw error;
  }
}

export function fixture(t) {
  const { repo: source, base } = repositorySeed();
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-verify-'));
  t.after(() => removeDirectory(temp));
  const repo = path.join(temp, 'repo');
  const output = path.join(temp, 'output');
  // Each case can change its own refs, index, config and object database.
  fs.cpSync(source, repo, { recursive: true, verbatimSymlinks: true });
  fs.mkdirSync(output);
  const git = (...args) => gitIn(repo, ...args);
  const args = (...extra) => [cli, 'verification', '--dir', output, ...extra];
  function run(code, ...extra) {
    const res = spawnSync(process.execPath, args(...extra), { cwd: repo, encoding: 'utf8' });
    assert.equal(res.status, code, res.stderr + res.stdout);
    return res.stdout && JSON.parse(res.stdout);
  }
  return { repo, output, git, base, run, args };
}
