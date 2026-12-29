import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { markdownAnchors } from './report-anchors.mjs';
import { evidenceFolder, evidencePathKey, isEvidenceImage, maskRecord, readMaskLedger, sha256File } from './mask-ledger.mjs';

export const pathKey = name => process.platform === 'win32' ? name.toLowerCase() : name;

function below(parent, child) {
  return withinRoot(path.relative(parent, child));
}

function withinRoot(relative) {
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

// A new output directory can still alias a group through a junction in its parent.
function resolveAncestor(file) {
  if (fs.lstatSync(file, { throwIfNoEntry: false })) return fs.realpathSync.native(file);
  if (path.dirname(file) === file) throw new Error('Cannot resolve output path: ' + file);
  return path.join(resolveAncestor(path.dirname(file)), path.basename(file));
}

function canonical(file) {
  try { return fs.realpathSync.native(file); }
  catch { return resolveAncestor(file); }
}

export function checkSeparateDirectories(root, destination) {
  const a = canonical(root);
  const b = canonical(destination);
  if (below(a, b) || below(b, a)) throw new Error('OutputDir must be separate from group outputs.');
}

class MissingArtifact extends Error {
  constructor(reference, file) {
    super('Missing artifact: ' + reference);
    this.file = file;
  }
}

export function artifact(root, reference, literal = false, requireContent = false, withStat = false) {
  const name = literal ? reference : reference?.split('#', 1)[0];
  if (!name || path.win32.isAbsolute(name) || name.includes(':')) throw new Error('Unsafe artifact path: ' + reference);
  const relativeName = name.replaceAll('\\', '/');
  const folder = relativeName.split('/', 1)[0];
  if (folder.toLowerCase() !== 'evidence') return checkedArtifact(root, relativeName, reference, requireContent, withStat);
  const requested = path.join(root, folder);
  // Backtracking may remove the first folder from the resolved path entirely.
  if (/\/\.\.(?:\/|$)/.test(relativeName)) {
    if (fs.lstatSync(requested, { throwIfNoEntry: false })) return checkedArtifact(root, relativeName, reference, requireContent, withStat);
  } else {
    try { return checkedArtifact(root, relativeName, reference, requireContent, withStat); }
    catch (error) {
      if (!(error instanceof MissingArtifact) || (error.file !== requested && error.file !== path.normalize(root))) throw error;
    }
  }
  const actual = evidenceFolder(root) ?? folder;
  return checkedArtifact(root, actual + relativeName.slice(folder.length), reference, requireContent, withStat);
}

function checkedArtifact(root, relativeName, reference, requireContent, withStat) {
  const file = path.resolve(root, relativeName);
  const relative = path.relative(root, file);
  if (!withinRoot(relative) || file === root) throw new Error('Artifact escapes outputDir: ' + reference);
  const parts = relative.split(path.sep);
  const absoluteRoot = path.isAbsolute(root);
  let current = path.normalize(root);
  for (let index = 0; ; index++) {
    const stat = fs.lstatSync(current, { throwIfNoEntry: false, bigint: withStat && index === parts.length });
    if (!stat) throw new MissingArtifact(reference, current);
    if (stat.isSymbolicLink()) throw new Error('Linked artifact not accepted: ' + reference);
    if (index === parts.length) {
      if (!stat.isFile()) throw new Error('Missing artifact: ' + reference);
      if (requireContent && !stat.size) throw new Error('Empty passing evidence: ' + reference);
      return withStat ? { file, stat } : file;
    }
    current = absoluteRoot && index + 1 === parts.length ? file : path.join(current, parts[index]);
  }
}

// Older converted archives retained the original image name in the result.
// The archive's masking record ties that exact original to its WebP derivative.
function archivedImage(ledger, original) {
  const webp = original.replace(/\.[^.]+$/, '.webp');
  const source = maskRecord(ledger, webp)?.derivedFrom;
  return typeof source?.name === 'string' && evidencePathKey(original) === evidencePathKey(source.name) &&
    typeof source.sha256 === 'string' && /^[a-f\d]{64}$/i.test(source.sha256) ? webp : null;
}

const markdownUtf8 = new TextDecoder('utf-8', { fatal: true });
const changedEvidence = name => new Error('Evidence changed during summary: ' + name);

function sameEvidenceVersion(a, b) {
  return a && b && a.dev === b.dev && a.ino === b.ino && a.size === b.size &&
    a.ctimeNs === b.ctimeNs && a.mtimeNs === b.mtimeNs;
}

/** 從已檢查的普通檔案讀取，拒絕讀取前後身分或版本改變。 */
export function readObserved({ file, stat }, read) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    if (!sameEvidenceVersion(stat, fs.fstatSync(fd, { bigint: true }))) throw changedEvidence(file);
    const value = read(fd);
    if (!sameEvidenceVersion(stat, fs.fstatSync(fd, { bigint: true }))) throw changedEvidence(file);
    return value;
  } finally { fs.closeSync(fd); }
}

export function hashAttachment(file) {
  const stat = fs.lstatSync(file, { bigint: true });
  if (!stat.isFile() || !stat.size) throw new Error('Invalid attachment');
  return readObserved({ file, stat }, sha256File).toLowerCase();
}

export function evidenceChecker(root) {
  return groupEvidenceChecker(root, { forSummary: false }).check;
}

export function groupEvidenceChecker(root, { forSummary = true } = {}) {
  let ledger;
  const images = new Map(), conversions = new Map();
  const sections = new Map(), spellings = new Map();
  const passing = new Set(), attachments = new Map();
  function check(reference, passed) {
    const hash = reference.indexOf('#');
    const name = hash < 0 ? reference : reference.slice(0, hash);
    let converted = forSummary ? conversions.get(name)?.mapped : undefined;
    let observed = spellings.get(converted ?? name);
    if (!observed) {
      try { observed = artifact(root, reference, false, passed, true); }
      catch (error) {
        if (!(error instanceof MissingArtifact)) throw error;
        const original = path.posix.normalize(name.replaceAll('\\', '/'));
        if (!/^evidence\/.*\.(?:png|jpe?g|bmp)$/is.test(original)) throw error;
        ledger ??= readMaskLedger(root);
        const mapped = archivedImage(ledger, original);
        if (!mapped) throw error;
        observed = artifact(root, mapped, true, passed, true);
        conversions.set(name, { original, mapped, sourceHash: maskRecord(ledger, mapped).derivedFrom.sha256 });
        converted = mapped;
      }
    }
    const { file, stat: before } = observed;
    if (passed && !before.size) throw new Error('Empty passing evidence: ' + reference);
    if (forSummary && passed) passing.add(file);
    if (forSummary && (passed || converted)) spellings.set(converted ?? name, observed);
    if (hash !== -1 && /\.(?:md|markdown)$/i.test(file)) {
      let fragment;
      try { fragment = decodeURIComponent(reference.slice(hash + 1)); }
      catch { throw new Error('Invalid Markdown evidence fragment: ' + reference); }
      let section = sections.get(file);
      if (!section) {
        const bytes = readObserved(observed, fs.readFileSync);
        let markdown;
        try { markdown = markdownUtf8.decode(bytes); }
        catch { throw new Error('Invalid UTF-8 Markdown evidence: ' + file); }
        section = { anchors: markdownAnchors(markdown),
          digest: forSummary && createHash('sha256').update(bytes).digest('hex').toUpperCase() };
        if (attachments.has(file) && attachments.get(file) !== section.digest) throw changedEvidence(file);
        sections.set(file, section);
      }
      if (!fragment || !section.anchors.has(fragment)) throw new Error('Missing Markdown evidence anchor: ' + reference);
      if (forSummary) spellings.set(name, observed);
    }
    if (!passed && !converted) return;
    if (!isEvidenceImage(file)) {
      if (forSummary && !sections.has(file) && !attachments.has(file)) {
        attachments.set(file, readObserved(observed, sha256File));
      }
      return;
    }
    if (images.has(file)) return;
    ledger ??= readMaskLedger(root);
    const relative = path.relative(root, file).split(path.sep).join('/');
    const record = maskRecord(ledger, relative);
    if (!/^evidence\//i.test(relative) || typeof record?.sha256 !== 'string' ||
        record.sha256.toUpperCase() !== readObserved(observed, sha256File)) throw new Error('Invalid image masking: ' + reference);
    images.set(file, { relative, digest: record.sha256.toUpperCase() });
  }
  function recheck() {
    // Ordinary spellings go straight through path.resolve before the first filesystem
    // probe. Only an evidence/ prefix can choose another folder at recheck time.
    const resolved = new Map();
    for (const [name, { file }] of spellings) {
      if (!/^evidence(?:[\\/]|$)/i.test(name)) {
        if (resolved.has(file)) continue;
      }
      const observed = artifact(root, name, true, passing.has(file), true);
      if (observed.file !== file) throw changedEvidence(name);
      resolved.set(file, observed);
    }
    function checkDigest(file, expected) {
      const current = resolved.get(file);
      // Even a stable inode can be rewritten with the same size in one filesystem
      // clock tick. Hash once per distinct file after checking all its references.
      if (readObserved(current, sha256File) !== expected ||
          !sameEvidenceVersion(current.stat, fs.lstatSync(file, { bigint: true, throwIfNoEntry: false }))) throw changedEvidence(file);
    }
    for (const [file, { digest }] of sections) checkDigest(file, digest);
    for (const [file, digest] of attachments) if (!sections.has(file)) checkDigest(file, digest);
    if (!images.size) return;
    const current = readMaskLedger(root);
    for (const [name, { original, mapped, sourceHash }] of conversions) {
      try { artifact(root, name, true); }
      catch (error) {
        if (!(error instanceof MissingArtifact)) throw error;
        if (archivedImage(current, original) === mapped && maskRecord(current, mapped).derivedFrom.sha256 === sourceHash) continue;
      }
      throw changedEvidence(name);
    }
    for (const [file, { relative, digest }] of images) {
      const currentHash = maskRecord(current, relative)?.sha256;
      if (typeof currentHash !== 'string' || currentHash.toUpperCase() !== digest) {
        throw changedEvidence(relative);
      }
      checkDigest(file, digest);
    }
  }
  /** 以實際驗證的附件、章節和封存轉檔綁定結案預覽，不對外提供本機路徑。 */
  function fingerprint() {
    const rows = [...sections, ...attachments, ...images].map(([file, row]) => [file, row.digest ?? row]);
    return createHash('sha256').update(JSON.stringify([rows, [...conversions]])).digest('hex');
  }
  return { check, recheck, fingerprint };
}

// editablePaths uses PowerShell string wildcards: * and ? also match separators,
// [a-z] is a character class, and a backtick quotes the following character.
export function wildcard(pattern, ignoreCase = process.platform === 'win32') {
  const tokens = pattern.match(/\x60[\s\S]|\[(?:\x60[\s\S]|[^\]])+\]|[^\x60[*?]+|[\s\S]/g) || [];
  const escape = char => char.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&');
  const regex = tokens.map(token => {
    if (token === '*') return '[\\s\\S]*';
    if (token === '?') return '[\\s\\S]';
    if (token.length > 1 && token.startsWith('\x60')) return escape(token.slice(1));
    if (token.length > 1 && token[0] === '[') {
      const chars = token.slice(1, -1).match(/\x60[\s\S]|[\s\S]/g);
      return '[' + chars.map(c => c === '-' ? '-' : '\\u' + c.at(-1).charCodeAt(0).toString(16).padStart(4, '0')).join('') + ']';
    }
    return escape(token);
  });
  return new RegExp('^' + regex.join('') + '$', ignoreCase ? 'i' : '');
}

export function checkModifiedPaths(paths, editable) {
  const literals = editable.length >= 16 ? new Set() : null;
  const patterns = [];
  for (const pattern of editable) {
    if (literals && !/[\x60*?\[]/.test(pattern)) literals.add(pattern);
    else patterns.push(wildcard(pattern));
  }
  let asciiLiterals, casePatterns;
  for (const file of paths) {
    if (path.win32.isAbsolute(file) || file.includes(':') || /(^|[\\/])\.\.([\\/]|$)/.test(file)) {
      throw new Error('Unsafe modified path: ' + file);
    }
    if (literals?.has(file) || patterns.some(re => re.test(file))) continue;
    if (literals && process.platform === 'win32') {
      // Non-Unicode regexp /i never folds a non-ASCII character into ASCII.
      if (!/[^\x00-\x7f]/.test(file)) {
        asciiLiterals ??= new Set(Array.from(literals).filter(s => !/[^\x00-\x7f]/.test(s)).map(s => s.toLowerCase()));
        if (asciiLiterals.has(file.toLowerCase())) continue;
      } else {
        casePatterns ??= Array.from(literals).filter(s => /[^\x00-\x7f]/.test(s)).map(pattern => wildcard(pattern));
        if (casePatterns.some(re => re.test(file))) continue;
      }
    }
    throw new Error('Unauthorized modification: ' + file);
  }
}
