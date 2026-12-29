import { spawnSync } from 'node:child_process';
import { childEnvironment } from './child-environment.mjs';
import fs from 'node:fs';
import path from 'node:path';

const begin = '# BEGIN bdd-skills managed ignores';
const end = '# END bdd-skills managed ignores';
const rules = [
  '/.bdd/', '!/.bdd/', '/.bdd/*', '!/.bdd/modules/', '!/.bdd/config.json',
  '/.bdd/modules/**/*', '!/.bdd/modules/**/', '!/.bdd/modules/**/*.feature', '!/.bdd/modules/**/MODULE.md',
];
const probes = [
  '.bdd/__bdd_ignore_probe__/REPORT.md', '.bdd/__bdd_ignore_probe__/shot.png',
  '.bdd/modules/__bdd_ignore_probe__/case.feature', '.bdd/modules/__bdd_ignore_probe__/MODULE.md',
  '.bdd/modules/__bdd_ignore_probe__/log.txt', '.bdd/modules/root.feature', '.bdd/config.json',
];

/** 在背景查驗忽略規則，Git 不需要本輪及後續輪次的授權。 */
function git(repo, args, statuses = [0], input) {
  const result = spawnSync('git', ['-c', 'core.quotepath=false', '-C', repo, ...args], {
    encoding: 'utf8', input, windowsHide: true, env: childEnvironment(), maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (!statuses.includes(result.status)) throw new Error(result.stderr.trim() || 'Git command failed.');
  return result;
}

function isSource(file) {
  return file === '.bdd/config.json' || /^\.bdd\/modules\/(?:[\s\S]*\/)?(?:[^/]+\.feature|MODULE\.md)$/.test(file);
}

function* listPaths(repo, ...args) {
  const output = git(repo, ['ls-files', '-z', ...args, '--', '.bdd/']).stdout;
  let start = 0;
  for (let end = output.indexOf('\0'); end >= 0; end = output.indexOf('\0', start)) {
    if (end > start) yield output.slice(start, end);
    start = end + 1;
  }
}

export function isIgnoredPath(repo, relative) {
  return checkIgnoredPaths(repo, [relative])[0];
}

export function checkIgnoredPaths(repo, relatives) {
  const files = relatives.map(relative => './' + relative.split(path.sep).join('/'));
  const input = files.map(file => file + '\0').join('');
  // Without --no-index or --verbose, Git returns only the untracked paths it actually ignores.
  const ignored = new Set(git(repo, ['check-ignore', '-z', '--stdin'], [0, 1], input).stdout.split('\0'));
  return files.map(file => ignored.has(file));
}

function* ignoreFieldBatches(repo, files) {
  let maxPaths = 4096;
  function* query(batch) {
    const input = batch.join('\0') + '\0';
    let output;
    try {
      output = git(repo, ['check-ignore', '--no-index', '-z', '-v', '--non-matching', '--stdin'], [0, 1], input).stdout;
    } catch (error) {
      // Verbose output repeats the matching rule for each path. Long rules can exceed maxBuffer.
      if (error.code !== 'ENOBUFS' || batch.length === 1) throw error;
      const middle = Math.ceil(batch.length / 2);
      maxPaths = Math.min(maxPaths, middle);
      yield* query(batch.slice(0, middle));
      yield* query(batch.slice(middle));
      return;
    }
    yield { output, batch };
  }
  let batch = [], bytes = 0;
  for (const file of files) {
    const size = Buffer.byteLength(file) + 1;
    if (batch.length && (batch.length >= maxPaths || bytes + size > 256 * 1024)) {
      yield* query(batch);
      batch = [];
      bytes = 0;
    }
    batch.push(file);
    bytes += size;
  }
  if (batch.length) yield* query(batch);
}

function fillQuotedRules(repo, rows) {
  const args = ['check-ignore', '--no-index', '-v'];
  if (rows.length > 1) {
    // Git accepts C-quoted paths on plain stdin and returns its usual human-readable diagnostics.
    const input = rows.map(({ path }) => '"' + path.replace(/[\x00-\x1f\x7f"\\]/g,
      char => '\\' + char.charCodeAt(0).toString(8).padStart(3, '0')) + '"\n').join('');
    try {
      const lines = git(repo, [...args, '--non-matching', '--stdin'], [0, 1], input).stdout.split('\n');
      if (lines.length === rows.length + 1 && lines.at(-1) === '') {
        for (let i = 0; i < rows.length; i++) {
          if (!lines[i].startsWith('::\t')) rows[i].rule.push(lines[i].trimEnd());
        }
        return;
      }
    } catch (error) {
      if (error.code !== 'ENOBUFS') throw error;
    }
    // Keep the other rows batched when one rule spans lines or the output overflows.
    const middle = Math.ceil(rows.length / 2);
    fillQuotedRules(repo, rows.slice(0, middle));
    fillQuotedRules(repo, rows.slice(middle));
    return;
  }
  const detail = git(repo, [...args, '--', rows[0].path], [0, 1]).stdout.trimEnd();
  if (detail) rows[0].rule.push(detail);
}

function* findFailures(repo, paths, format = 'full') {
  // Apply only needs a yes/no decision. Consume probes first and avoid sorting the entire inventory.
  const files = format === 'stop' ? paths : [...paths].sort();
  for (const { output, batch } of ignoreFieldBatches(repo, files)) {
    const failures = [];
    const quoted = [];
    let start = 0, next = 0;
    while (start < output.length) {
      const sourceEnd = output.indexOf('\0', start);
      const lineEnd = output.indexOf('\0', sourceEnd + 1);
      const patternEnd = output.indexOf('\0', lineEnd + 1);
      const fileEnd = output.indexOf('\0', patternEnd + 1);
      if (sourceEnd < 0 || lineEnd < 0 || patternEnd < 0 || fileEnd < 0) throw new Error('Incomplete git check-ignore response.');
      const sourceStart = start;
      start = fileEnd + 1;
      const file = output.slice(patternEnd + 1, fileEnd);
      if (file !== batch[next++]) throw new Error('Unexpected path in git check-ignore response.');
      const expectedIgnored = !isSource(file);
      const ignored = sourceEnd !== sourceStart && output[lineEnd + 1] !== '!';
      if (ignored === expectedIgnored) continue;
      if (format === 'stop') { yield file; return; }
      if (format === 'brief') { yield file; continue; }
      if (sourceStart === sourceEnd) {
        failures.push(format === 'compact' ? { path: file, expectedIgnored, rulePrefix: null } : { path: file, expectedIgnored, rule: [] });
        continue;
      }
      const source = output.slice(sourceStart, sourceEnd);
      if (/[\x00-\x1f\x7f"\\]/.test(file + source)) {
        const row = { path: file, expectedIgnored, rule: [] };
        failures.push(row);
        quoted.push(row);
      } else {
        const prefix = source + ':' + output.slice(sourceEnd + 1, lineEnd) + ':' + output.slice(lineEnd + 1, patternEnd);
        failures.push(format === 'compact' && !/\s$/.test(file) ? { path: file, expectedIgnored, rulePrefix: prefix }
          : { path: file, expectedIgnored, rule: [(prefix + '\t' + file).trimEnd()] });
      }
    }
    if (next !== batch.length) throw new Error('Incomplete git check-ignore response.');
    if (quoted.length) fillQuotedRules(repo, quoted);
    yield* failures;
  }
}

function preflight(repo, brief) {
  const paths = new Set(probes);
  const tracked = brief ? { trackedOutputCount: 0, firstTrackedOutput: null } : { trackedOutputs: [] };
  let previousTracked;
  function addTracked(file) {
    // Git lists the stages of an unmerged index entry consecutively.
    if (file === previousTracked) return;
    previousTracked = file;
    if (brief) {
      tracked.trackedOutputCount++;
      tracked.firstTrackedOutput ??= file;
    } else tracked.trackedOutputs.push(file);
  }
  try {
    for (const row of listPaths(repo, '-t', '--cached', '--others')) {
      const file = row.slice(2);
      paths.add(file);
      if (row[0] !== '?' && !isSource(file)) addTracked(file);
    }
  } catch (error) {
    // Status tags can push a formerly readable inventory past Git's output buffer.
    if (error.code !== 'ENOBUFS') throw error;
    for (const file of listPaths(repo)) if (!isSource(file)) addTracked(file);
    for (const file of listPaths(repo, '--cached', '--others')) paths.add(file);
  }
  return { tracked, paths };
}

export function compactGitignoreResult({ failures, ...result }) {
  const groups = [];
  let failureCount = 0;
  for (const failure of failures) {
    failureCount++;
    const { path, expectedIgnored, rule } = failure;
    let { rulePrefix } = failure;
    if (rulePrefix === undefined) {
      const suffix = '\t' + path;
      // Quoted or trimmed display paths may require the entire original row.
      if (rule.length && (rule.length !== 1 || !rule[0].endsWith(suffix))) {
        groups.push(failure);
        continue;
      }
      rulePrefix = rule.length ? rule[0].slice(0, -suffix.length) : null;
    }
    const previous = groups.at(-1);
    if (previous?.rulePrefix === rulePrefix && previous.expectedIgnored === expectedIgnored) {
      previous.paths.push(path);
    } else {
      groups.push({ expectedIgnored, rulePrefix, paths: [path] });
    }
  }
  return { ...result, failureCount, failureGroups: groups };
}

export function ensureGitignore(repo, check, format = 'full') {
  if (format === true) format = 'compact';
  const top = git(repo, ['rev-parse', '--show-toplevel'], [0, 128]);
  if (top.status !== 0) throw new Error('Repo must be a Git working tree.');
  const root = top.stdout.replace(/\r?\n$/, '');
  const { tracked, paths } = preflight(root, check && format === 'brief');
  if (check) {
    const failures = findFailures(root, paths, format);
    if (format === 'brief') {
      let failureCount = 0, firstFailure = null;
      for (const file of failures) {
        failureCount++;
        firstFailure ??= { path: file, expectedIgnored: !isSource(file) };
      }
      return { repo: root, updated: false, failureCount, firstFailure, ...tracked };
    }
    return format === 'compact' ? compactGitignoreResult({ repo: root, updated: false, failures, ...tracked })
      : { repo: root, updated: false, failures: [...failures], ...tracked };
  }
  if (findFailures(root, paths, 'stop').next().done) return { repo: root, updated: false, failures: [], ...tracked };

  const ignore = path.join(root, '.gitignore');
  const originalStat = fs.lstatSync(ignore, { throwIfNoEntry: false });
  if (originalStat?.isDirectory()) throw new Error('.gitignore is a directory.');
  if (originalStat && (!originalStat.isFile() || originalStat.nlink !== 1)) throw new Error('Refusing to edit a linked or non-regular .gitignore.');
  const original = originalStat ? fs.readFileSync(ignore) : Buffer.alloc(0);
  if (original.includes(0) || (original[0] === 0xff && original[1] === 0xfe) || (original[0] === 0xfe && original[1] === 0xff)) {
    throw new Error('Cannot append Git rules to a UTF-16 or binary .gitignore.');
  }
  const content = new TextDecoder().decode(original);
  if (content.split(/\r?\n/).some(line => line === begin || line === end)) {
    throw new Error('Managed ignore block exists but validation fails; inspect conflicting rules before editing.');
  }
  const newline = content.includes('\r\n') ? '\r\n' : '\n';
  const prefix = content && !content.endsWith('\n') ? newline : '';
  const addition = Buffer.from(prefix + [begin, ...rules, end, ''].join(newline));
  const handle = fs.openSync(ignore, originalStat ? 'r+' : 'wx+');
  const opened = fs.fstatSync(handle);
  try {
    if ((originalStat && (originalStat.dev !== opened.dev || originalStat.ino !== opened.ino)) ||
        opened.nlink !== 1 || !fs.readFileSync(handle).equals(original)) throw new Error('.gitignore changed during preflight; retry.');
    try {
      fs.writeFileSync(handle, addition);
      const current = preflight(root, false);
      if (!findFailures(root, current.paths, 'stop').next().done) throw new Error('Conflicting nested ignore rules; automatic changes rolled back.');
      return { repo: root, updated: true, failures: [], ...current.tracked };
    } catch (error) {
      const current = fs.lstatSync(ignore, { throwIfNoEntry: false });
      if (current && current.dev === opened.dev && current.ino === opened.ino && current.nlink === 1) {
        const bytes = fs.readFileSync(ignore);
        const appended = bytes.subarray(original.length);
        if (bytes.subarray(0, original.length).equals(original) && appended.equals(addition.subarray(0, appended.length))) {
          if (originalStat) fs.ftruncateSync(handle, original.length);
          else fs.unlinkSync(ignore);
        } else throw new Error('.gitignore changed during validation; further edits have been preserved.');
      }
      throw error;
    }
  } finally {
    fs.closeSync(handle);
  }
}
