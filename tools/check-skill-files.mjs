import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

// Check names as shipped on Linux, even when running on a case-insensitive checkout.
export function checkSkillFiles(root, configuredRoot) {
  if (typeof configuredRoot !== 'string' || !/^(?:\.\/)?skills\/?$/.test(configuredRoot)) {
    throw new Error('Expected .codex-plugin/plugin.json skills to point to ./skills/');
  }
  const directories = new Map();
  function contents(dir) {
    if (!directories.has(dir)) {
      const entries = readdirSync(path.join(root, dir), { withFileTypes: true });
      directories.set(dir, new Map(entries.map(entry => [entry.name, entry])));
    }
    return directories.get(dir);
  }
  const skills = [...contents('skills').values()].filter(item => item.isDirectory() && !item.name.startsWith('.'));
  if (!skills.length) throw new Error('No skills found in skills/');
  function fileFrom(dir, target, source) {
    const file = path.posix.join(dir, target);
    let parent = 'skills';
    const segments = file.split('/');
    if (segments.shift() === parent && !path.win32.isAbsolute(target) && !target.includes('\\')) {
      for (const [i, name] of segments.entries()) {
        const entry = contents(parent).get(name);
        if (i === segments.length - 1 && entry?.isFile()) return path.join(root, file);
        if (!entry?.isDirectory()) break;
        parent += '/' + name;
      }
    }
    throw new Error(source + ' refers to a missing or incorrectly cased file: ' + target);
  }
  for (const { name } of skills) {
    const dir = 'skills/' + name;
    const source = dir + '/SKILL.md';
    const text = readFileSync(fileFrom(dir, 'SKILL.md', dir), 'utf8');
    const header = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)?.[1] ?? '';
    const field = key => header.split(/\r?\n/).find(line => line.startsWith(key + ':'))?.slice(key.length + 1).trim();
    if (field('name') !== name || !field('description')) throw new Error(source + ' requires a matching name and description');
    for (const [, href] of text.matchAll(/\]\(([^\s)]+)\)/g)) {
      const target = href.split(/[?#]/, 1)[0];
      if (target && !/^[a-z][\w+.-]*:/i.test(target)) fileFrom(dir, decodeURIComponent(target), source);
    }
    if (!contents(dir).has('evals')) continue;
    const evalPath = dir + '/evals/evals.json';
    const suite = JSON.parse(readFileSync(fileFrom(dir, 'evals/evals.json', dir), 'utf8'));
    if (suite?.skill_name !== name || !Array.isArray(suite.evals)) throw new Error('Invalid skill suite in ' + evalPath);
    const ids = new Set();
    for (const row of suite.evals) {
      if (!Number.isSafeInteger(row?.id) || ids.has(row.id)) throw new Error('Invalid or duplicate id in ' + evalPath);
      ids.add(row.id);
      if (!Array.isArray(row.files)) throw new Error('Expected files array in ' + evalPath + ' #' + row.id);
      for (const file of row.files) fileFrom(dir, file, evalPath + ' #' + row.id);
    }
  }
}
