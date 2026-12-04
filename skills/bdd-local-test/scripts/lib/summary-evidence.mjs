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

export function artifact(root, reference, literal = false, requireContent = false) {
  const name = literal ? reference : reference?.split('#', 1)[0];
  if (!name || path.win32.isAbsolute(name) || name.includes(':')) throw new Error('Unsafe artifact path: ' + reference);
  const relativeName = name.replaceAll('\\', '/');
  const folder = relativeName.split('/', 1)[0];
  if (folder.toLowerCase() !== 'evidence') return checkedArtifact(root, relativeName, reference, requireContent);
  const requested = path.join(root, folder);
  // Backtracking may remove the first folder from the resolved path entirely.
  if (/\/\.\.(?:\/|$)/.test(relativeName)) {
    if (fs.lstatSync(requested, { throwIfNoEntry: false })) return checkedArtifact(root, relativeName, reference, requireContent);
  } else {
    try { return checkedArtifact(root, relativeName, reference, requireContent); }
    catch (error) {
      if (!(error instanceof MissingArtifact) || (error.file !== requested && error.file !== path.normalize(root))) throw error;
    }
  }
  const actual = evidenceFolder(root) ?? folder;
  return checkedArtifact(root, actual + relativeName.slice(folder.length), reference, requireContent);
}

function checkedArtifact(root, relativeName, reference, requireContent) {
  const file = path.resolve(root, relativeName);
  const relative = path.relative(root, file);
  if (!withinRoot(relative) || file === root) throw new Error('Artifact escapes outputDir: ' + reference);
  const parts = relative.split(path.sep);
  const absoluteRoot = path.isAbsolute(root);
  let current = path.normalize(root);
  for (let index = 0; ; index++) {
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stat) throw new MissingArtifact(reference, current);
    if (stat.isSymbolicLink()) throw new Error('Linked artifact not accepted: ' + reference);
    if (index === parts.length) {
      if (!stat.isFile()) throw new Error('Missing artifact: ' + reference);
      if (requireContent && !stat.size) throw new Error('Empty passing evidence: ' + reference);
      return file;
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

export function evidenceChecker(root) {
  return groupEvidenceChecker(root, { forSummary: false }).check;
}

export function groupEvidenceChecker(root, { forSummary = true } = {}) {
  let ledger;
  const images = new Map(), conversions = new Map();
  const sections = new Map(), spellings = new Map();
  function check(reference, passed) {
    const hash = reference.indexOf('#');
    const name = hash < 0 ? reference : reference.slice(0, hash);
    let file = hash >= 0 && /\.(?:md|markdown)$/i.test(name) ? spellings.get(name) : null, converted;
    if (!file) {
      try { file = artifact(root, reference, false, passed); }
      catch (error) {
        if (!(error instanceof MissingArtifact)) throw error;
        const original = path.posix.normalize(name.replaceAll('\\', '/'));
        if (!/^evidence\/.*\.(?:png|jpe?g|bmp)$/is.test(original)) throw error;
        ledger ??= readMaskLedger(root);
        const mapped = archivedImage(ledger, original);
        if (!mapped) throw error;
        file = artifact(root, mapped, true, passed);
        conversions.set(name, { original, mapped, sourceHash: maskRecord(ledger, mapped).derivedFrom.sha256 });
        converted = mapped;
      }
    }
    if (hash !== -1 && /\.(?:md|markdown)$/i.test(file)) {
      let fragment;
      try { fragment = decodeURIComponent(reference.slice(hash + 1)); }
      catch { throw new Error('Invalid Markdown evidence fragment: ' + reference); }
      let section = sections.get(file);
      if (!section) {
        const bytes = fs.readFileSync(file);
        let markdown;
        try { markdown = markdownUtf8.decode(bytes); }
        catch { throw new Error('Invalid UTF-8 Markdown evidence: ' + file); }
        section = { anchors: markdownAnchors(markdown),
          digest: forSummary && createHash('sha256').update(bytes).digest('hex').toUpperCase() };
        sections.set(file, section);
      }
      if (!fragment || !section.anchors.has(fragment)) throw new Error('Missing Markdown evidence anchor: ' + reference);
      if (forSummary) spellings.set(name, file);
    }
    if ((!passed && !converted) || !isEvidenceImage(file)) return;
    if (forSummary) spellings.set(converted || name, file);
    if (images.has(file)) return;
    ledger ??= readMaskLedger(root);
    const relative = path.relative(root, file).split(path.sep).join('/');
    const record = maskRecord(ledger, relative);
    const before = forSummary && fs.lstatSync(file, { bigint: true });
    if (!/^evidence\//i.test(relative) || typeof record?.sha256 !== 'string' ||
        record.sha256.toUpperCase() !== sha256File(file)) throw new Error('Invalid image masking: ' + reference);
    images.set(file, { relative, digest: record.sha256.toUpperCase(), before });
  }
  function recheck() {
    // Ordinary spellings go straight through path.resolve before the first filesystem
    // probe. Only an evidence/ prefix can choose another folder at recheck time.
    const ordinary = new Set();
    for (const [name, file] of spellings) {
      if (!/^evidence(?:[\\/]|$)/i.test(name)) {
        if (ordinary.has(file)) continue;
        ordinary.add(file);
      }
      if (artifact(root, name, true) !== file) throw changedEvidence(name);
    }
    for (const [file, { digest }] of sections) if (sha256File(file) !== digest) throw changedEvidence(file);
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
    for (const [file, { relative, digest, before }] of images) {
      const currentHash = maskRecord(current, relative)?.sha256;
      if (typeof currentHash !== 'string' || currentHash.toUpperCase() !== digest) {
        throw changedEvidence(relative);
      }
      const after = fs.lstatSync(file, { bigint: true });
      // A stable file identity and timestamps avoid rereading large screenshots.
      if ((!before.ino || !before.dev || before.ino !== after.ino || before.dev !== after.dev || before.size !== after.size ||
          before.ctimeNs !== after.ctimeNs || before.mtimeNs !== after.mtimeNs) && sha256File(file) !== digest) {
        throw changedEvidence(relative);
      }
    }
  }
  return { check, recheck };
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
