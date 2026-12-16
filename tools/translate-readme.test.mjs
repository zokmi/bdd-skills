import assert from 'node:assert/strict';
import { test } from 'node:test';
import { render, sourceHash, translate } from './translate-readme.mjs';

const header = source => '<!-- markdown-translator:' + sourceHash(source) + ' -->\n';
const source = '# BDD Skills\n\n- [Run](old.md) `cmd`\n- Read me.\n';
const current = header(source) + '# BDD Skills\n\n* [執行](old.md) `cmd`\n* 請閱讀。\n';

test('uses the recorded source across multiple edits, preserves reviewed text and translates new text once', async () => {
  const next = source.replace('old.md', 'new.md').replace('`cmd`', '`cmd2`') +
    '- New feature\n- New feature\n\n```sh\necho test\n```\n';
  const calls = [];
  const result = await render(next, current, {
    previous: hash => { assert.equal(hash, sourceHash(source)); return source; },
    translateText: async text => { calls.push(text); return '新功能'; },
  });
  assert.deepEqual(calls, ['New feature']);
  assert.equal(result, header(next) + '# BDD Skills\n\n- [執行](new.md) `cmd2`\n- 請閱讀。\n' +
    '- 新功能\n- 新功能\n\n```sh\necho test\n```\n');
});

test('matching source preserves manual changes and does not call the service', async () => {
  assert.equal(await render(source, current, { translateText: assert.fail, previous: assert.fail }), current);
  assert.equal(sourceHash(source.replaceAll('\n', '\r\n')), sourceHash(source));
});

test('editing a single sentence preserves the target list style and context-specific translations', async () => {
  const base = '- Run\n- Run\n- Old text\n';
  const target = header(base) + '* 執行\n* 啟動\n* 舊文字\n';
  const next = base.replace('Old text', 'New text');
  const updated = await render(next, target, {
    previous: () => base,
    translateText: async text => { assert.equal(text, 'New text'); return '新文字'; },
  });
  assert.equal(updated, header(next) + '* 執行\n* 啟動\n* 新文字\n');
});

test('rejects a mismatched baseline, unaligned translation or markup inserted by the service', async () => {
  const next = source + '\nHello\n';
  const options = { previous: () => source, translateText: async () => '[click](https://example.org)' };
  await assert.rejects(render(next, current, { ...options, previous: () => 'wrong' }), /source/i);
  await assert.rejects(render(next, current.replace('old.md', 'wrong.md'), options), /structure/i);
  await assert.rejects(render(next, current, options), /structure/i);
});

test('honors 429 Retry-After and backs off on server errors without logging source text', async () => {
  const waits = [], messages = [];
  const replies = [new Response('', { status: 429, headers: { 'Retry-After': '3' } }),
    new Response('', { status: 503 }), Response.json([[['新'], ['功能']]])];
  const result = await translate('New feature', { request: async () => replies.shift(),
    sleep: async ms => waits.push(ms), warn: message => messages.push(message) });
  assert.equal(result, '新功能');
  assert.deepEqual(waits, [3000, 2000]);
  assert.match(messages.join(' '), /429.*503/);
  assert.doesNotMatch(messages.join(' '), /New feature/);
});

test('reports permanent HTTP errors once and refuses empty responses or exhausted retries', async () => {
  let calls = 0;
  const options = { sleep: async () => {}, warn: () => {}, request: async () => {
    calls++; return new Response('denied', { status: 403 });
  } };
  await assert.rejects(translate('Read', options), /HTTP 403/);
  assert.equal(calls, 1);
  await assert.rejects(translate('Read', { ...options, request: async () => Response.json([]) }), /invalid/i);
  calls = 0;
  await assert.rejects(translate('Read', { ...options, request: async () => {
    calls++; return new Response('', { status: 502 });
  } }), /HTTP 502/);
  assert.equal(calls, 4);
});
