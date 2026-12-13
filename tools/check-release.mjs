import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { isCliEntry } from '../skills/bdd-local-test/scripts/lib/cli-entry.mjs';
import { checkSkillFiles } from './check-skill-files.mjs';

export function checkRelease(root, tag) {
  function readJson(file) {
    try { return JSON.parse(readFileSync(path.join(root, file), 'utf8')); }
    catch (cause) { throw new Error('Cannot read ' + file + ': ' + cause.message, { cause }); }
  }
  const { name, version } = readJson('plugin.json');
  if (typeof version !== 'string' || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)) {
    throw new Error('Invalid plugin version: ' + version);
  }
  if (typeof name !== 'string' || !name.trim()) throw new Error('Missing plugin name in plugin.json');
  if (tag !== undefined && tag !== 'v' + version) throw new Error('Release tag must match plugin.json: expected v' + version);
  let skills;
  for (const [file, marketplace] of [
    ['.claude-plugin/plugin.json', '.claude-plugin/marketplace.json'],
    ['.codex-plugin/plugin.json', '.agents/plugins/marketplace.json'],
  ]) {
    const client = readJson(file);
    if (file === '.codex-plugin/plugin.json') skills = client.skills;
    if (client.version !== version || client.name !== name) throw new Error(file + ' name and version must match plugin.json');
    const plugins = readJson(marketplace)?.plugins;
    if (!Array.isArray(plugins) || plugins.filter(plugin => plugin?.name === name).length !== 1) {
      throw new Error(marketplace + ' must list ' + name + ' exactly once');
    }
  }
  checkSkillFiles(root, skills);
  if (tag === undefined) return version;
  function git(args) {
    const result = spawnSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true });
    if (result.error) throw result.error;
    return result;
  }
  const refs = git(['rev-parse', '--revs-only', 'HEAD', 'refs/tags/' + tag + '^{commit}', 'refs/remotes/origin/main^{commit}', '--']);
  if (refs.status !== 0) throw new Error(refs.stderr.trim() || 'Unable to resolve HEAD, ' + tag + ' or origin/main');
  const [head, tagged, main] = refs.stdout.trim().split(/\r?\n/);
  if (tagged !== head) throw new Error(tag + ' points to ' + tagged + ' but HEAD is ' + head);
  if (tagged !== main) {
    const ancestry = git(['merge-base', '--is-ancestor', tagged, main]);
    if (ancestry.status === 1) throw new Error(tag + ' is not on origin/main');
    if (ancestry.status !== 0) throw new Error(ancestry.stderr.trim() || 'Unable to check origin/main ancestry');
  }
  return version;
}

if (isCliEntry(import.meta)) {
  try {
    const { values } = parseArgs({ options: { tag: { type: 'string' } } });
    console.log('Plugin version ' + checkRelease(process.cwd(), values.tag) + ' verified.');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
