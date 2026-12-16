import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { setTimeout } from 'node:timers/promises';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { isCliEntry } from '../skills/bdd-local-test/scripts/lib/cli-entry.mjs';

const header = /^<!-- markdown-translator:([a-f0-9]{64}) -->\r?\n/;
const normalize = text => text.replaceAll('\r\n', '\n');
export const sourceHash = text => createHash('sha256').update(normalize(text)).digest('hex');

// The header can predate several pushes when the last translation failed.
function previousSource(hash) {
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8', windowsHide: true });
  for (const id of git('log', '--format=%H', '--diff-filter=AM', '--', 'README.md').trim().split('\n')) {
    const source = git('show', id.trim() + ':README.md');
    if (sourceHash(source) === hash) return normalize(source);
  }
  throw new Error('Recorded README source missing. Fetch full history or request a full translation.');
}

function parse(markdown) {
  const texts = [];
  const tree = fromMarkdown(markdown);
  // Compare structure, including code, link destinations and HTML, independent of offsets.
  const shape = JSON.stringify(tree, (key, value) => {
    if (key === 'position') return undefined;
    if (value?.type !== 'text') return value;
    const { start, end } = value.position;
    texts.push({ start: start.offset, end: end.offset, raw: markdown.slice(start.offset, end.offset) });
    return { type: 'text' };
  });
  return { texts, shape };
}

function aligned(source, target) {
  const translated = parse(target);
  if (translated.shape !== source.shape) throw new Error('README Markdown structure changed. Check links, code and formatting.');
  return translated.texts;
}

export async function translate(text, { request = fetch, sleep = setTimeout, warn = console.warn } = {}) {
  const url = new URL('https://translate.googleapis.com/translate_a/single');
  url.search = new URLSearchParams({ client: 'gtx', sl: 'en', tl: 'zh-TW', dt: 't', q: text });
  for (let attempt = 1; ; attempt++) {
    let response;
    try {
      response = await request(url, { signal: AbortSignal.timeout(15000) });
    } catch (error) {
      if (attempt === 4) throw new Error('Translation request failed: ' + (error.cause?.code ?? error.name));
    }
    if (response?.ok) {
      const segments = (await response.json())[0];
      if (!Array.isArray(segments) || !segments.length || segments.some(row => typeof row?.[0] !== 'string')) {
        throw new Error('Invalid translation response');
      }
      const result = segments.map(row => row[0]).join('').trim();
      if (!result) throw new Error('Invalid empty translation');
      return result;
    }
    const status = response?.status;
    const message = 'Translation ' + (status ? 'HTTP ' + status : 'network error') + ' (attempt ' + attempt + '/4)';
    const retryAfter = response?.headers.get('retry-after');
    await response?.body?.cancel();
    if (attempt === 4 || (status && status !== 429 && status !== 408 && status < 500)) throw new Error(message);
    const retryMs = /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - Date.now();
    const delay = Math.max(1000 * 2 ** (attempt - 1), retryMs || 0);
    if (delay > 60000) throw new Error(message + ' Retry-After exceeds 60 seconds');
    warn(message + ', retrying in ' + delay + ' ms');
    await sleep(delay);
  }
}

export async function render(source, current, { previous = previousSource, translateText = translate } = {}) {
  const hash = sourceHash(source);
  const original = parse(source);
  const stored = header.exec(current);
  const memory = new Map();
  let template = source, slots = original.texts, prior;
  if (current) {
    if (!stored) throw new Error('README.zh-TW.md has no source hash. Check the file before translating.');
    const base = stored[1] === hash ? source : previous(stored[1]);
    if (sourceHash(base) !== stored[1]) throw new Error('Incorrect README source revision');
    const old = parse(base);
    const body = current.slice(stored[0].length);
    const target = aligned(old, body);
    if (stored[1] === hash) return current;
    if (old.shape === original.shape) {
      // For prose-only edits, keep the target formatting and local wording at each position.
      template = body;
      slots = target;
      prior = old.texts;
    }
    old.texts.forEach(({ raw }, i) => {
      const value = target[i].raw;
      memory.set(raw, memory.has(raw) && memory.get(raw) !== value ? null : value);
    });
  }

  let out = '', offset = 0;
  for (const [i, { start, end }] of slots.entries()) {
    const { raw } = original.texts[i];
    out += template.slice(offset, start);
    if (prior?.[i].raw === raw) {
      out += slots[i].raw;
    } else if (memory.get(raw) != null) {
      out += memory.get(raw);
    } else {
      let value = raw;
      if (/[a-z]/i.test(raw) && !/^(BDD Skills|English|Codex|Claude Code [\d.+]+)$/.test(raw.trim())) {
        const translated = await translateText(raw.trim());
        value = raw.replace(raw.trim(), () => translated);
      }
      memory.set(raw, value);
      out += value;
    }
    offset = end;
  }
  out += template.slice(offset);
  aligned(original, out);
  return '<!-- markdown-translator:' + hash + ' -->\n' + out;
}

if (isCliEntry(import.meta)) {
  const file = 'README.zh-TW.md';
  const source = normalize(readFileSync('README.md', 'utf8'));
  const current = existsSync(file) ? normalize(readFileSync(file, 'utf8')) : '';
  let requests = 0;
  const result = await render(source, process.argv.includes('--full') ? '' : current, {
    translateText: async text => { requests++; return translate(text); },
  });
  if (result !== current) writeFileSync(file, result);
  console.log('README.zh-TW.md: ' + (result === current ? 'unchanged' : 'updated') + ', translated fragments: ' + requests);
}
