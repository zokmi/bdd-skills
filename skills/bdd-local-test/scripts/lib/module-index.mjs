import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

const relative = (root, file) => path.relative(root, file).split(path.sep).join('/') || '.';
const compare = (a, b) => a.localeCompare(b);
const compareEntries = (a, b) => compare(a.name, b.name);
export const modulePrefixPattern = /^[A-Z]{2,3}$/;
// Preserve the leading BOM in full-text comparisons. The line parser trims it.
const featureDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** 嚴格解碼並標示文件編碼錯誤，供 CLI 安全分類，保留原有診斷供本機使用。 */
function decodeDocument(bytes, label) {
  try { return featureDecoder.decode(bytes); }
  catch {
    const error = new Error('Invalid UTF-8 in ' + label);
    error.code = 'ERR_BDD_DOCUMENT_ENCODING';
    throw error;
  }
}

/** 接受既有字串或 UTF-8 位元組，不以替代字元略過損壞的情境。 */
export function featureText(bytes, name) {
  if (typeof bytes === 'string') return bytes;
  return decodeDocument(bytes, 'Feature' + (name ? ': ' + name : ''));
}

// Each block ends at a line boundary. Only a line spanning reads needs a private copy.
function* lineBlocks(file, buffer) {
  const fd = fs.openSync(file, 'r');
  try {
    const fragments = [];
    for (;;) {
      const length = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (!length) break;
      const bytes = buffer.subarray(0, length);
      const end = Math.max(bytes.lastIndexOf(10), bytes.lastIndexOf(13)) + 1;
      if (end) {
        let block = bytes.subarray(0, end);
        if (fragments.length) {
          fragments.push(block);
          block = Buffer.concat(fragments);
          fragments.length = 0;
        }
        if (end < length) fragments.push(Buffer.from(bytes.subarray(end)));
        yield block;
      } else fragments.push(Buffer.from(bytes));
    }
    if (fragments.length) yield fragments.length === 1 ? fragments[0] : Buffer.concat(fragments);
  } finally {
    fs.closeSync(fd);
  }
}

function* metadataLines(file, buffer) {
  let afterCR = false;
  for (const bytes of lineBlocks(file, buffer)) {
    let start = afterCR && bytes[0] === 10 ? 1 : 0;
    afterCR = bytes.at(-1) === 13;
    while (start < bytes.length) {
      let end = start;
      while (end < bytes.length && bytes[end] !== 10 && bytes[end] !== 13) end++;
      const line = decodeDocument(bytes.subarray(start, end), 'MODULE.md: ' + file);
      yield line;
      start = end + (bytes[end] === 13 && bytes[end + 1] === 10 ? 2 : 1);
    }
  }
}

function metadata(file, buffer, pathsOnly) {
  const data = Object.create(null);
  let key, lineNumber = 0;
  // The prose following the closing delimiter can be much larger than the manifest.
  for (const line of metadataLines(file, buffer)) {
    lineNumber++;
    if (lineNumber === 1) {
      if (line.trim() !== '---') throw new Error('MODULE.md 缺少開頭的 --- front matter：' + file);
      continue;
    }
    if (line.trim() === '---') return data;
    if (!line.trim()) continue;
    const item = line.match(/^\s+-\s+(.+?)\s*$/);
    if (item) {
      if (!key) throw new Error('front matter 第 ' + lineNumber + ' 行的清單項目前面缺少鍵名：' + file);
      if (!pathsOnly || key === 'paths') data[key].push(item[1]);
      continue;
    }
    const field = line.match(/^([A-Za-z]+):\s*(.*?)\s*$/);
    if (!field) throw new Error('無法解析 front matter 第 ' + lineNumber + ' 行：' + file);
    key = field[1].toLowerCase();
    if (Object.hasOwn(data, key)) throw new Error('front matter 第 ' + lineNumber + ' 行的鍵名重複：' + key + '（' + file + '）');
    if (!pathsOnly || key === 'paths') data[key] = field[2] ? [field[2]] : [];
    else data[key] = undefined; // Track the key without collecting values for path-only queries.
  }
  if (!lineNumber) throw new Error('MODULE.md 缺少開頭的 --- front matter：' + file);
  throw new Error('front matter 沒有結尾的 ---：' + file);
}

function readFeature(file, root, hashFeatures, retainedSources) {
  const feature = relative(root, file);
  const bytes = fs.readFileSync(file);
  if (retainedSources?.has(feature)) retainedSources.set(feature, bytes);
  return parseFeature(bytes, feature, hashFeatures);
}

export const scenarioIdTag = /^@[A-Z]{2,3}-\d{2,}$/;
function* idsOnTagLine(line) {
  const comment = line.search(/\s#/);
  const tags = comment < 0 ? line : line.slice(0, comment);
  for (const match of tags.matchAll(/(?:^|\s)@([A-Z]{2,3}-\d{2,})(?=\s|$)/g)) yield match[1];
}
function tagTokens(line) {
  const end = line.search(/\s#/);
  return (end < 0 ? line : line.slice(0, end)).split(/\s+/);
}
// 舊版單號只供選測使用，避免出現在情境標籤與序列化結果。
const legacyIssues = new WeakMap();

/** 依舊版來源判斷是否符合工單，無來源時回傳 undefined。 */
export function matchesLegacyIssue(scenario, issue) {
  return legacyIssues.get(scenario)?.has('@#' + issue);
}

export const scenarioIds = tags => tags.filter(t => scenarioIdTag.test(t)).map(t => t.slice(1));
const isMethodTag = tag => tag === '@UI' || tag === '@API' || tag === '@DB';
export const scenarioMethods = tags => tags.filter(isMethodTag).map(t => t.slice(1));

// A stored preview may omit derived fields only when its tags reproduce them in order.
export function hasMatchingScenarioTags({ tags, ids, methods }) {
  if (!Array.isArray(tags) || !Array.isArray(ids) || !Array.isArray(methods)) return false;
  let id = 0, method = 0;
  for (const tag of tags) {
    if (typeof tag !== 'string') return false;
    if (isMethodTag(tag)) {
      if (methods[method++] !== tag.slice(1)) return false;
    } else if (scenarioIdTag.test(tag) && ids[id++] !== tag.slice(1)) return false;
  }
  return id === ids.length && method === methods.length;
}

export function parseFeature(bytes, feature, hashFeatures = false) {
  return scanFeature(bytes, feature, hashFeatures);
}

// Verification only needs IDs attached to declared headings, in source order.
// Use the same fence, comment and localization rules without retaining scenario rows.
export function readDeclaredScenarioIds(bytes) {
  return scanFeature(bytes, undefined, false, new Set());
}

function scanFeature(bytes, feature, hashFeatures, declared) {
  const scenarios = [];
  const unindexedScenarios = [];
  let tags = [];
  let lastTagLine;
  let docString;
  const text = featureText(bytes, feature);
  const newline = /\r\n?|\n/g;
  let next, lineNumber = 0;
  do {
    const start = newline.lastIndex;
    next = newline.exec(text);
    const line = text.slice(start, next?.index ?? text.length).trim();
    lineNumber++;
    const delimiter = line.slice(0, 3);
    if (docString) {
      if (delimiter === docString) docString = undefined;
      continue;
    }
    if (delimiter === '"""' || delimiter === '```') {
      docString = delimiter;
      if (!tags.length) continue;
      // Opening a literal also ends the scope of pending, unattached tags.
    }
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('@')) {
      if (declared) {
        for (const id of idsOnTagLine(line)) tags.push(id);
      } else if (/\s/.test(line)) {
        for (const tag of tagTokens(line)) if (tag.startsWith('@')) tags.push(tag);
      } else tags.push(line);
      lastTagLine = lineNumber;
      continue;
    }
    if (!tags.length && (declared || (!line.includes(':') && !line.includes('：')))) continue;
    const indexedTitle = line.match(/^(?:場景大綱|場景|劇本大綱|劇本|Scenario Outline|Scenario Template|Scenario|Example)\s*[:：]\s*(.*)$/i);
    const title = indexedTitle ?? line.match(/^(?:Démonstration|Scénario|Plan du scénario|Exemple|情境(?:大綱)?|场景(?:大纲)?|剧本(?:大纲)?)\s*[:：]\s*(\S.*)$/iu);
    if (declared) {
      if (title) for (const id of tags) declared.add(id);
    } else if (title) {
      const ids = [], methods = [];
      for (const tag of tags) {
        if (isMethodTag(tag)) methods.push(tag.slice(1));
        else if (scenarioIdTag.test(tag)) ids.push(tag.slice(1));
      }
      const rows = indexedTitle ? scenarios : unindexedScenarios;
      const issues = new Set(tags.filter(tag => /^@#\d+$/.test(tag)));
      if (issues.size) tags = tags.filter(tag => !issues.has(tag));
      const scenario = { line: lineNumber, title: title[1], tags, ids, methods };
      if (issues.size) legacyIssues.set(scenario, issues);
      rows.push(scenario);
    } else {
      const ids = scenarioIds(tags);
      // Reserve stray IDs for number allocation without treating them as scenarios.
      if (ids.length) unindexedScenarios.push({ line: lineNumber, ids, unattached: true });
    }
    tags = [];
  } while (next);
  if (declared) return declared;
  const result = { feature, scenarios };
  const trailingIds = scenarioIds(tags);
  if (trailingIds.length) unindexedScenarios.push({ line: lastTagLine, ids: trailingIds, unattached: true });
  if (unindexedScenarios.length) result.unindexedScenarios = unindexedScenarios;
  if (docString) result.unterminatedDocString = true;
  if (unindexedScenarios.length || !scenarios.length || docString) result.requiresFullFeature = true;
  if (hashFeatures) result.sha256 = createHash('sha256').update(bytes).digest('hex').toUpperCase();
  // 僅供本機 lint 與設計覆蓋檢查使用，不把註解帶入索引或交接 JSON。
  if (designBasis.test(text) || unresolved.test(text)) {
    Object.defineProperty(result, 'design', { value: designSignals(text, reviewableScenarios(result)) });
  }
  return result;
}

const designBasis = /(?<![@\w])UI-\d+\b|設計(?:稿|基準|規格|原型|規範)|原型|線框圖|[Ff]igma/;
const unresolved = /待確認|尚待核准|未決/;
const mismatch = /不同|不符|不一致|落差|差異/;
const appearance = /(?:字(?:型|級|體)|邊框|圓角|間距|內距|外距|行高|顏色|背景色|寬度|高度|尺寸|對齊|字重|(?<![\w-])(?:font(?:-size|-weight)?|border|gap|padding|margin|color|background|width|height|display|line-height)\b|\d(?:px|rem|em)\b)/i;

/** 以既有情境標頭切分前置註解、標籤及步驟。無情境時掃描模組本文。 */
export function designSignals(text, scenarios = []) {
  let delimiter;
  const lines = text.split(/\r\n?|\n/).map(raw => {
    const line = raw.trim();
    const marker = line.slice(0, 3);
    if (delimiter) {
      if (marker === delimiter) delimiter = undefined;
      return '';
    }
    if (marker !== '"""' && marker !== '```') return line;
    delimiter = marker;
    return '';
  });
  const starts = scenarios.map(({ line }) => {
    let start = line - 1;
    while (start && /^(?:#|@|$)/.test(lines[start - 1])) start--;
    return start;
  });
  const groups = [];
  for (let i = -1; i < scenarios.length; i++) {
    const start = starts[i] ?? 0;
    const group = lines.slice(start, starts[i + 1]);
    const content = group.join('\n');
    const idPattern = /(?<![@\w])UI-\d+\b/g;
    const ids = [...new Set(content.match(idPattern) ?? [])];
    const notes = [];
    let assertion = false;
    for (const [index, note] of group.entries()) {
      const comment = note.startsWith('#') || note.startsWith('@');
      const basis = designBasis.test(note);
      if ((unresolved.test(note) && (i < 0 || comment || basis)) || (basis && mismatch.test(note))) {
        notes.push({ line: start + index + 1, note, ids: note.match(idPattern) ?? [] });
      }
      if (!comment && /^(?:那麼|那麽|則|並且|而且|且|但是|同時|Then\b|And\b|But\b|\|)/i.test(note) && appearance.test(note)) assertion = true;
    }
    if (designBasis.test(content) || notes.length) {
      groups.push({ scenario: scenarios[i], ids, notes, referenced: designBasis.test(content), assertion });
    }
  }
  return groups;
}

// Include supported tagged headings that required full-file review in the quick index.
export function reviewableScenarios(feature) {
  if (!feature.unindexedScenarios?.length) return feature.scenarios;
  const legacy = feature.unindexedScenarios.filter(s => !s.unattached);
  return legacy.length ? feature.scenarios.concat(legacy).sort((a, b) => a.line - b.line) : feature.scenarios;
}

export function declaredScenarioIds(feature) {
  const ids = new Set();
  for (const scenario of reviewableScenarios(feature)) {
    for (const id of scenario.ids) ids.add(id);
  }
  return ids;
}

export function checkScenarioIds(available, selected, feature) {
  if (!selected.length) throw new Error('情境檔 ' + feature + ' 缺少指定編號');
  const missing = selected.filter(id => !available.has(id.toUpperCase()));
  if (missing.length) throw new Error('情境檔 ' + feature + ' 找不到指定編號：' + missing.join('、'));
}

function moduleIndex(root, { hashFeatures = false, moduleName, retainedSources, pathsOnly = false, manifestsOnly = pathsOnly } = {}) {
  const base = path.join(root, '.bdd', 'modules');
  const modules = [];
  const orphans = [];
  let manifestBuffer, idsBuffer;
  function visit(dir, remaining) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
    catch (error) {
      if (dir === base && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return;
      throw error;
    }
    if (remaining?.length) {
      const [name, ...rest] = remaining;
      const matches = entries.filter(entry => entry.isDirectory() && entry.name.toLowerCase() === name);
      for (const entry of matches.sort(compareEntries)) visit(path.join(dir, entry.name), rest);
      return;
    }
    // Only directories, manifests and Feature files participate in the index.
    const wanted = manifestsOnly ? /^module\.md$/i : /^module\.md$|\.feature$/i;
    const relevant = entries.filter(entry => entry.isDirectory() ? remaining === undefined : wanted.test(entry.name));
    relevant.sort(compareEntries);
    const features = [], children = [];
    let file, error;
    for (const entry of relevant) {
      const name = path.join(dir, entry.name);
      if (entry.isDirectory()) children.push(name);
      else if (entry.isFile() || (entry.isSymbolicLink() && fs.statSync(name, { throwIfNoEntry: false })?.isFile())) {
        if (entry.name.toLowerCase() === 'module.md') {
          if (file) error = '同一目錄有多份 MODULE.md：' + file + '、' + name;
          else file = name;
        }
        else features.push(name);
      }
    }
    if (file) {
      let fields = {};
      if (!error) {
        try { fields = metadata(file, manifestBuffer ??= Buffer.allocUnsafe(8192), pathsOnly); } catch (err) { error = err.message; }
      }
      let parsed;
      function* readFeatures(hash = hashFeatures) {
        for (const feature of features) yield readFeature(feature, root, hash, retainedSources);
      }
      modules.push({
        name: relative(base, dir), file, error, prefix: (fields.prefix || []).join(' '),
        paths: fields.paths || [], removed: (fields.removed || []).map(s => s.split(/\s+/)[0]),
        features() { return parsed ??= [...readFeatures()]; },
        iterateFeatures(hash = hashFeatures) { return parsed ?? readFeatures(hash); },
        *reservedIds() {
          if (parsed) {
            yield* indexedIds(parsed);
            return;
          }
          // All ID tags outside doc strings reserve numbers, even those without a heading.
          for (const feature of features) {
            const markers = /(?:^|[\r\n])[^\S\r\n]*(@[^\r\n]*|"""|```)/g;
            let delimiter;
            for (const block of lineBlocks(feature, idsBuffer ??= Buffer.allocUnsafe(64 * 1024))) {
              for (const [, marker] of featureText(block, feature).matchAll(markers)) {
                if (marker[0] === '@') {
                  if (!delimiter) yield* idsOnTagLine(marker);
                } else if (!delimiter) delimiter = marker;
                else if (delimiter === marker) delimiter = undefined;
              }
            }
          }
        },
      });
    } else {
      for (const feature of features) orphans.push(relative(root, feature));
    }
    for (const child of children) visit(child);
  }
  const parts = moduleName === '.' ? [] : moduleName?.replaceAll('\\', '/').toLowerCase().split('/');
  visit(base, parts);
  return { modules: modules.sort((a, b) => compare(a.file, b.file)), orphans };
}

function* indexedIds(features) {
  for (const feature of features) {
    for (const row of feature.scenarios) yield* row.ids;
    if (feature.unindexedScenarios) for (const row of feature.unindexedScenarios) yield* row.ids;
  }
}

function nextId(m, features) {
  if (!modulePrefixPattern.test(m.prefix)) throw new Error('無法取號，模組前綴必須是 2–3 個大寫英文字母：' + m.file);
  let max = '0';
  function consider(id) {
    const match = /^(.*)-(\d+)$/.exec(id);
    if (!match || match[1] !== m.prefix) return;
    const digits = match[2].replace(/^0+(?=\d)/, '');
    if (digits.length > max.length || (digits.length === max.length && digits > max)) max = digits;
  }
  for (const id of m.removed) consider(id.toUpperCase());
  const ids = !features && m.reservedIds ? m.reservedIds() : indexedIds(features ?? m.features());
  for (const id of ids) consider(id);
  return m.prefix + '-' + String(BigInt(max) + 1n).padStart(2, '0');
}

const normalizedGlob = glob => glob.includes('\\') ? glob.replaceAll('\\', '/') : glob;
const universalGlob = glob => glob === '**' || glob === '**/*' || glob === '**\\*';

function globRegex(glob) {
  const pattern = glob.replace(/\*\*\/|\*\*|[*?]|[.+^${}()|[\]]/g, token => {
    if (token === '**/') return '(?:.*/)?';
    if (token === '**') return '.*';
    if (token === '*') return '[^/]*';
    if (token === '?') return '[^/]';
    return '\\' + token;
  });
  return new RegExp('^' + pattern + '$', 'is');
}

function impactMatcher(modules, fileCount, firstOnly = false) {
  // For short queries a linear scan is cheaper than building a directory index.
  if (firstOnly && modules.some(module => module.paths.some(universalGlob))) return () => true;
  const patternCount = modules.reduce((n, m) => n + m.paths.length, 0);
  if (patternCount < 256 && fileCount * patternCount < 8192) {
    if (firstOnly) {
      // A coverage lookup needs each distinct glob at most once per file.
      const globs = new Set();
      for (const module of modules) for (const glob of module.paths) globs.add(normalizedGlob(glob));
      const unique = [...globs];
      const patterns = [];
      return file => unique.some((glob, i) => (patterns[i] ??= globRegex(glob)).test(file));
    }
    const byGlob = new Map();
    const rules = modules.map(({ name, paths }) => ({ name, patterns: paths.some(universalGlob) ? null : paths.map(raw => {
      const glob = normalizedGlob(raw);
      if (!byGlob.has(glob)) byGlob.set(glob, { glob });
      return byGlob.get(glob);
    }) }));
    return file => rules.filter(rule => !rule.patterns || rule.patterns.some(pattern => {
      if (pattern.file !== file) {
        pattern.file = file;
        pattern.matches = (pattern.regex ??= globRegex(pattern.glob)).test(file);
      }
      return pattern.matches;
    }));
  }

  const byDirectory = new Map();
  const exactPaths = new Map();
  const byGlob = new Map();
  const general = [];
  const unconditional = [];
  for (const [index, module] of modules.entries()) {
    if (!firstOnly && module.paths.some(universalGlob)) { unconditional.push(index); continue; }
    for (const raw of module.paths) {
      const glob = normalizedGlob(raw);
      // A manifest may enumerate hundreds of files in one directory. Only
      // ASCII literals have the same case folding here as the non-Unicode /i.
      if (!/[?*\u0080-\uFFFF]/.test(glob)) {
        const key = glob.toLowerCase();
        if (!exactPaths.has(key)) exactPaths.set(key, new Set());
        if (!firstOnly) exactPaths.get(key).add(index);
        continue;
      }
      const existing = byGlob.get(glob);
      if (existing) {
        if (!firstOnly && existing.index !== index && existing.also?.at(-1) !== index) {
          (existing.also ??= []).push(index);
        }
        continue;
      }
      const literal = glob.split(/[?*]/, 1)[0];
      const directory = literal.slice(0, literal.lastIndexOf('/') + 1);
      const rule = { index, glob, regex: null };
      byGlob.set(glob, rule);
      // Unicode RegExp /i folding can differ from toLowerCase (e.g. Greek sigma).
      if (directory && /^[\x00-\x7f]+$/.test(directory)) {
        const key = directory.toLowerCase();
        const suffix = glob.slice(directory.length);
        rule.subtree = suffix === '**' || suffix === '**/*';
        if (!byDirectory.has(key)) byDirectory.set(key, []);
        byDirectory.get(key).push(rule);
      } else {
        general.push(rule);
      }
    }
  }
  let previousDirectory, directoryRules, asciiDirectory, subtreeOnly, directoryResult;
  return file => {
    const exact = exactPaths.size && /^[\x00-\x7f]*$/.test(file) && exactPaths.get(file.toLowerCase());
    if (firstOnly && exact) return true;
    const directory = file.slice(0, file.lastIndexOf('/') + 1);
    if (!exact && directory === previousDirectory && directoryResult !== undefined) return directoryResult;
    const found = firstOnly ? null : new Set(unconditional);
    if (exact) for (const index of exact) found.add(index);
    function check(rules, matchedAsciiDirectory = false) {
      for (const rule of rules) {
        if (!rule.also && found?.has(rule.index)) continue;
        // Most directory buckets never match a changed path.
        if ((matchedAsciiDirectory && rule.subtree) || (rule.regex ??= globRegex(rule.glob)).test(file)) {
          if (firstOnly) return true;
          found.add(rule.index);
          if (rule.also) for (const index of rule.also) found.add(index);
        }
      }
    }
    // Sorted changes commonly share the same directory. Reuse its candidate buckets only.
    if (directory !== previousDirectory) {
      directoryRules = [];
      directoryResult = undefined;
      asciiDirectory = /^[\x00-\x7f]*$/.test(directory);
      const key = directory.toLowerCase();
      for (let slash = key.indexOf('/'); slash >= 0; slash = key.indexOf('/', slash + 1)) {
        const rules = byDirectory.get(key.slice(0, slash + 1));
        if (rules) directoryRules.push(rules);
      }
      previousDirectory = directory;
      if (firstOnly && asciiDirectory && directoryRules.some(rules => rules.some(rule => rule.subtree))) {
        // A complete subtree also covers siblings that have their own rules.
        directoryResult = true;
        return true;
      }
      // Entire-subtree globs have identical results for every filename in this directory.
      subtreeOnly = !general.length && asciiDirectory && directoryRules.every(rules => rules.every(rule => rule.subtree));
    }
    if (check(general)) return true;
    const covered = directoryRules.some(rules => check(rules, asciiDirectory));
    const result = firstOnly ? covered : [...found].sort((a, b) => a - b).map(i => modules[i]);
    if (subtreeOnly && !exact) directoryResult = result;
    return result;
  };
}

export function sourcePath(input, gitNames) {
  // A backslash in a Git name is a filename character. Use Windows spelling only as a fallback for user input.
  const stripDot = file => file.includes('./') ? file.replace(/(^|\/)(?:\.\/)+/g, '$1') : file;
  if (!input.includes('\\')) return stripDot(input);
  if (gitNames) {
    const literal = stripDot(input);
    if (gitNames.has(literal)) return literal;
  }
  return stripDot(input.replaceAll('\\', '/'));
}

function impactPaths(paths, gitPaths = []) {
  const gitNames = gitPaths.length && paths.some(input => input.includes('\\')) ? new Set(gitPaths) : undefined;
  const files = new Set();
  function add(file) {
    if (file && !file.startsWith('.bdd/')) files.add(file);
  }
  for (const input of paths) add(sourcePath(input, gitNames));
  for (const file of gitPaths) add(file);
  return [...files].sort(compare);
}

function matchImpact(modules, files, brief = false, countUnmatched = false) {
  const hits = new Map();
  const unmatched = [];
  let unmatchedCount = 0;
  if (!files.length) return { modules: [], ...(countUnmatched ? { unmatchedCount } : { unmatched }) };
  const matches = impactMatcher(modules.filter(m => !m.error), files.length);
  function addHits(matching, file, count) {
    for (const { name } of matching) {
      let hit = hits.get(name);
      if (!hit) {
        hit = brief ? { name, fileCount: 0 } : { name, files: [] };
        hits.set(name, hit);
      }
      if (brief) hit.fileCount += count;
      else hit.files.push(file);
    }
  }
  let previous, count = 0;
  for (const file of files) {
    const matching = matches(file);
    if (!matching.length) {
      if (countUnmatched) unmatchedCount++;
      else unmatched.push(file);
    } else if (!brief) {
      addHits(matching, file);
    } else {
      // Directory hits share a result array, so update every module once per run.
      if (matching !== previous) {
        if (previous) addHits(previous, undefined, count);
        previous = matching;
        count = 0;
      }
      count++;
    }
  }
  if (previous) addHits(previous, undefined, count);
  return { modules: [...hits.values()].sort((a, b) => compare(a.name, b.name)),
    ...(countUnmatched ? { unmatchedCount } : { unmatched }) };
}

function findImpact(modules, paths, { brief = false, fromGit = false } = {}) {
  return matchImpact(modules, fromGit ? paths.filter(file => !file.startsWith('.bdd/')) : impactPaths(paths), brief);
}

export function findUnmatched(modules, paths, { fromGit = false } = {}) {
  const files = fromGit ? paths : impactPaths(paths);
  if (!files.length) return [];
  let covered;
  return files.filter(file => {
    if (fromGit && file.startsWith('.bdd/')) return false;
    covered ??= impactMatcher(modules.filter(m => !m.error), files.length, true);
    return !covered(file);
  });
}

export function repositoryImpact(repo, paths, { brief = false, countUnmatched = false, gitPaths = [] } = {}) {
  // A --base-only request already has a sorted, distinct changedPaths result.
  const files = paths === undefined ? gitPaths.filter(file => !file.startsWith('.bdd/')) : impactPaths(paths, gitPaths);
  const modules = files.length ? moduleIndex(repo, { pathsOnly: true }).modules : [];
  return matchImpact(modules, files, brief, countUnmatched);
}

export { moduleIndex, findImpact, nextId, readFeature };
