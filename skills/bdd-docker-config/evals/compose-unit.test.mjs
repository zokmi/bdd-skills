import assert from 'node:assert/strict';
import { test } from 'node:test';
import { check } from '../scripts/compose-config.mjs';

const flags = ['-f', 'compose.yml', '--service', 'ui'];
const base = [...flags, '--internal'];
const ok = services => ({ status: 0, stdout: JSON.stringify({ services }) });

test('reject invalid and conflicting parameters without starting Docker', () => {
  let calls = 0;
  const run = () => { calls++; return ok({ ui: {} }); };
  for (const args of [
    [...base, '--project-name', 'a', '-p', 'b'], [...base, '--compose-bin', '  '],
    [...flags, '--publish', '127.0.0.1:80:80', '--publish', '127.0.0.1:80:90'],
    [...base, '--upstream', 'API=http://a', '--upstream', 'API=http://b'],
    ...['http://bad:99999', 'http://user:pass@api', 'http://api?a', 'http://api#frag'].map(url => [...base, '--upstream', 'API=' + url]),
  ]) assert.throws(() => check(args, run), /Repeated|Missing|Conflicting|Invalid/);
  assert.equal(calls, 0);
});
