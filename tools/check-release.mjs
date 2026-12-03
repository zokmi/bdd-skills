import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: { tag: { type: 'string' } } });
const readJson = file => JSON.parse(readFileSync(file, 'utf8'));
const { name, version } = readJson('plugin.json');
if (typeof version !== 'string' || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)) {
  throw new Error('Invalid plugin version: ' + version);
}
if (typeof name !== 'string' || !name.trim()) throw new Error('Missing plugin name in plugin.json');
for (const [file, marketplace] of [
  ['.claude-plugin/plugin.json', '.claude-plugin/marketplace.json'],
  ['.codex-plugin/plugin.json', '.agents/plugins/marketplace.json'],
]) {
  const client = readJson(file);
  if (client.version !== version || client.name !== name) throw new Error(file + ' name and version must match plugin.json');
  if (readJson(marketplace).plugins.filter(plugin => plugin.name === name).length !== 1) {
    throw new Error(marketplace + ' must list ' + name + ' exactly once');
  }
}
if (values.tag !== undefined) {
  if (values.tag !== 'v' + version) throw new Error('Release tag must match plugin.json: expected v' + version);
  const ref = 'refs/tags/' + values.tag + '^{commit}';
  const [head, tagged] = execFileSync('git', ['rev-parse', 'HEAD', ref], { encoding: 'utf8' }).trim().split(/\r?\n/);
  if (tagged !== head) throw new Error(values.tag + ' points to ' + tagged + ' but HEAD is ' + head);
  const ancestry = spawnSync('git', ['merge-base', '--is-ancestor', tagged, 'refs/remotes/origin/main'], { encoding: 'utf8' });
  if (ancestry.error) throw ancestry.error;
  if (ancestry.status === 1) throw new Error(values.tag + ' is not on origin/main');
  if (ancestry.status !== 0) throw new Error(ancestry.stderr.trim() || 'Unable to check origin/main ancestry');
}
console.log('Plugin version ' + version + ' verified.');
