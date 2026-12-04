import path from 'node:path';

const htmlTag = /<(\/?)([A-Za-z][\w:-]*)(?=\s|\/?>)(?:[^>"']|"[^"]*"|'[^']*')*>/g;
const thematicBreak = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:_[ \t]*){3,}|(?:-[ \t]*){3,})$/;
const namedEntities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function decodeEntities(value) {
  if (!value.includes('&')) return value;
  return value.replace(/&(amp|lt|gt|quot|apos|#\d+|#[xX][\da-fA-F]+);/g, (_, entity) => {
    if (entity[0] !== '#') return namedEntities[entity];
    const code = entity[1].toLowerCase() === 'x' ? Number.parseInt(entity.slice(2), 16) : Number(entity.slice(1));
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : '\ufffd';
  });
}

function escapedAt(text, index) {
  let start = index;
  while (start && text[start - 1] === '\\') start--;
  return (index - start) % 2 === 1;
}

// Only a run of exactly the same length can close a code span. Unpaired runs remain literal.
function withoutCodeSpans(line, preserveOffsets = false) {
  if (!line.includes('`')) return line;
  const runs = [...line.matchAll(/`+/g)];
  const nextByLength = new Map(), next = [];
  for (let i = runs.length - 1; i >= 0; i--) {
    const length = runs[i][0].length;
    next[i] = nextByLength.get(length);
    nextByLength.set(length, i);
  }
  let start = 0, result = '';
  for (let i = 0; i < runs.length; i++) {
    if (next[i] === undefined || escapedAt(line, runs[i].index)) continue;
    const open = runs[i].index;
    result += line.slice(start, open);
    i = next[i];
    start = runs[i].index + runs[i][0].length;
    result += preserveOffsets ? ' '.repeat(start - open) : ' ';
  }
  return start ? result + line.slice(start) : line;
}

// Report evidence uses Markdown heading fragments or explicit HTML anchors.
function headingSlug(title) {
  const visible = /[[<&*_]/.test(title) ? title.replace(/!?\[([^\]]*)\]\((?:[^()]|\([^()]*\))*\)/g, '$1')
    .replace(htmlTag, '').replace(/&(?:amp|lt|gt|quot|apos);/g, '')
    .replace(/(\*\*|__)(.+?)\1/g, '$2').replace(/(?<![\p{L}\p{N}])_([^_]+)_(?![\p{L}\p{N}])/gu, '$1') : title;
  return visible.trim().toLowerCase().replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, '').replaceAll(' ', '-');
}

function* reportLines(text) {
  let start = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  if (/\r(?!\n)/.test(text)) {
    for (const separator of text.matchAll(/\r\n?|\n/g)) {
      yield text.slice(start, separator.index);
      start = separator.index + separator[0].length;
    }
  } else {
    for (let end; (end = text.indexOf('\n', start)) !== -1; start = end + 1) {
      yield text.slice(start, end > start && text.charCodeAt(end - 1) === 13 ? end - 1 : end);
    }
  }
  yield text.slice(start);
}

// Collect line details only when an archive needs to check section contents.
function scanReport(markdown, visitRow) {
  // A Setext underline promotes the preceding row to a heading.
  let pendingRow;
  function queueRow(row) {
    if (pendingRow) visitRow(pendingRow);
    pendingRow = row;
  }
  const anchors = visitRow ? null : new Set();
  const nextSuffix = new Map();
  let fence, inComment = false, previous = '';
  for (let line of reportLines(markdown)) {
    // Quoting cannot turn ordinary code into a closing fence.
    if (!visitRow && fence && !line.includes(fence[0])) continue;
    // Plain prose can still become a Setext heading or contain a Markdown link.
    if (!fence && !inComment && line && !/^[ \t>#=~`-]/.test(line) && !line.includes('<')) {
      if (visitRow) queueRow({ line, markup: withoutCodeSpans(line) });
      previous = line;
      continue;
    }
    line = line.replace(/^(?: {0,3}>[ \t]?)+/, '');
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (fence) {
      if (marker?.[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = null;
      else if (visitRow && line.trim()) queueRow({ code: true, line });
      continue;
    }
    if (!inComment && marker && (marker[1][0] === '~' || !marker[2].includes('`'))) {
      fence = marker[1]; previous = ''; continue;
    }
    if (inComment) {
      const end = line.indexOf('-->');
      if (end === -1) continue;
      line = line.slice(end + 3);
      inComment = false;
    }
    if (/^(?: {4}|\t)/.test(line)) {
      if (visitRow && line.trim()) queueRow({ code: true, line });
      previous = '';
      continue;
    }
    if (line.includes('<!--')) {
      const markup = withoutCodeSpans(line, true);
      let visible = '', from = 0;
      for (let start = markup.indexOf('<!--'); start !== -1; start = markup.indexOf('<!--', from)) {
        if (escapedAt(line, start)) {
          visible += line.slice(from, start + 4);
          from = start + 4;
          continue;
        }
        visible += line.slice(from, start);
        const end = line.indexOf('-->', start + 4);
        inComment = end === -1;
        from = inComment ? line.length : end + 3;
      }
      line = visible + line.slice(from);
    }

    const html = withoutCodeSpans(line);
    const row = visitRow && { line, markup: html, ids: [] };
    if (html.includes('<')) {
      const markup = html.replace(htmlTag, (tag, closing, element, offset) => {
        if (escapedAt(html, offset)) return tag;
        // An angle-delimited Markdown destination can also look like a tag.
        let before = offset;
        while (before && (html[before - 1] === ' ' || html[before - 1] === '\t')) before--;
        if (html[before - 2] === ']' && (html[before - 1] === '(' || html[before - 1] === ':')) return tag;
        // Keep neighboring Markdown tokens separate when hiding a tag's attributes.
        if (closing) return ' ';
        element = element.toLowerCase();
        const seen = new Set();
        for (const attr of tag.matchAll(/\s+([^\s"'<>/=]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)) {
          const key = attr[1].toLowerCase(), value = attr[2] ?? attr[3] ?? attr[4];
          if (seen.has(key)) continue;
          seen.add(key);
          if (key === 'id' || (key === 'name' && element === 'a')) {
            const id = decodeEntities(value);
            anchors?.add(id);
            row?.ids.push(id);
          }
          if (row && ((element === 'img' && key === 'src') || (element === 'a' && key === 'href'))) {
            (row.links ??= []).push({ value, image: element === 'img' });
          }
        }
        return ' ';
      });
      if (row) row.markup = markup;
    }
    const atx = /^ {0,3}(#{1,6})(?:[ \t]+(.*?)|$)[ \t]*$/.exec(line);
    let title;
    if (atx) title = (atx[2] ?? '').replace(/(?:^|\s)#+\s*$/, '');
    else if (previous && /^ {0,3}(?:=+|-+)[ \t]*$/.test(line) &&
        !thematicBreak.test(previous) && !/^\s*(?:[-+*]\s|\d+[.)]\s|\||<)/.test(previous)) title = previous.trim() || undefined;
    if (title === undefined) {
      if (visitRow) queueRow(row);
      previous = line;
      continue;
    }
    previous = '';
    const base = headingSlug(title);
    let slug = base;
    let suffix = nextSuffix.get(base);
    if (suffix !== undefined) {
      do { slug = base + '-' + ++suffix; } while (nextSuffix.has(slug));
      nextSuffix.set(base, suffix);
    }
    nextSuffix.set(slug, 0);
    anchors?.add(slug);
    if (visitRow) {
      if (atx) queueRow(row);
      pendingRow.heading = { slug, level: atx ? atx[1].length : line.trim()[0] === '=' ? 1 : 2 };
    }
  }
  if (pendingRow) visitRow(pendingRow);
  return anchors;
}

export function markdownAnchors(markdown) {
  return scanReport(markdown);
}

function attachmentCollector() {
  const attachments = new Set();
  const definitions = new Map(), references = new Map();
  const labelKey = label => label.trim().replace(/\s+/g, ' ').toLowerCase();
  const opening = /\(\s*/y;
  const closing = /(?:\s+(?:"[^"]*"|'[^']*'|\([^()]*\)))?\s*\)/y;
  const delimiter = /[()\\\s]/g;
  const reference = /\[((?:\\.|[^\]\\])*)\]/sy;
  function inlineDestination(markup, offset) {
    opening.lastIndex = offset;
    if (!opening.test(markup)) return null;
    const start = opening.lastIndex;
    let end = start, value;
    if (markup[start] === '<') {
      end = markup.indexOf('>', start + 1);
      if (end === -1) return null;
      value = markup.slice(start + 1, end);
      end++;
    } else {
      let depth = 0;
      delimiter.lastIndex = start;
      let token;
      while ((token = delimiter.exec(markup))) {
        end = token.index;
        if (token[0] === '\\') {
          if (/[()\\]/.test(markup[end + 1] ?? '')) delimiter.lastIndex++;
        } else if (token[0] === '(') depth++;
        else if (token[0] === ')') {
          if (!depth) break;
          depth--;
        } else break;
      }
      if (!token || depth) return null;
      value = markup.slice(start, end);
    }
    closing.lastIndex = end;
    return closing.test(markup) ? { value: value.replace(/\\([()])/g, '$1'), end: closing.lastIndex } : null;
  }
  function add(destination, image) {
    destination = decodeEntities(destination);
    if (image && /^data:image\//i.test(destination)) {
      throw new Error('報告內嵌圖片須另存為 evidence/ 附件，供封存核對遮罩');
    }
    const local = /^(?:file:|[a-z]:[\\/])/i.test(destination);
    if (!local && /^(?:[a-z][\w+.-]*:|\/\/|#)/i.test(destination)) return;
    const suffix = destination.search(/[?#]/);
    let name = suffix < 0 ? destination : destination.slice(0, suffix);
    if (name.includes('%')) {
      try { name = decodeURIComponent(name); } catch { /* Preserve literal file names. */ }
    }
    if (name.includes('\\')) name = name.replaceAll('\\', '/');
    const evidenceFile = /\.(?:png|jpe?g|gif|bmp|webp|svg|avif|pdf|zip|har|log|txt|csv|tsv|json|xml|xlsx?|mp4|webm)$/i.test(name);
    if (name && (image || evidenceFile || /^(?:\.\/)*evidence\//i.test(name))) {
      // Only repeated separators and dot segments change an already slash-separated path.
      const needsNormalization = /\/\/|(?:^|\/)\.{1,2}(?:\/|$)/.test(name);
      attachments.add(needsNormalization ? path.posix.normalize(name) : name);
    }
  }
  function markdownLinks(markup) {
    // Link text can itself contain bracketed button names or an image.
    const openings = [];
    const tokens = /[\\[\]]/g;
    for (let token; (token = tokens.exec(markup));) {
      const i = token.index;
      if (markup[i] === '\\') { tokens.lastIndex++; continue; }
      if (markup[i] === '[') { openings.push(i); continue; }
      if (markup[i] !== ']' || !openings.length) continue;
      const start = openings.pop();
      const image = markup[start - 1] === '!' && !escapedAt(markup, start - 1);
      reference.lastIndex = i + 1;
      const direct = markup[i + 1] === '(' && inlineDestination(markup, i + 1);
      if (direct) {
        add(direct.value, image);
        tokens.lastIndex = direct.end;
      } else {
        const ref = reference.exec(markup);
        const key = labelKey(ref?.[1] || markup.slice(start + 1, i));
        references.set(key, references.get(key) || image);
        if (ref) tokens.lastIndex = reference.lastIndex;
      }
    }
  }
  function scan(markup, links) {
    if (markup.includes('[')) {
      const def = /^ {0,3}\[((?:\\.|[^\]\\])+)\]:\s*(?:<([^>]+)>|(\S+))/s.exec(markup);
      if (def) {
        const key = labelKey(def[1]);
        if (!definitions.has(key)) definitions.set(key, def[2] ?? def[3]);
        return false;
      }
      markdownLinks(markup);
    }
    if (links) for (const { value, image } of links) add(value, image);
    return true;
  }
  function finish() {
    for (const [key, image] of references) if (definitions.has(key)) add(definitions.get(key), image);
    return attachments;
  }
  return { scan, finish };
}

export function reportEvidence(markdown) {
  const populated = new Set(), sections = [], attachments = attachmentCollector();
  let pending = [];
  scanReport(markdown, row => {
    if (!row.code && !attachments.scan(row.markup, row.links)) return;
    if (row.ids?.length) pending.push(...row.ids);
    if (row.heading) {
      const { level, slug } = row.heading;
      while (sections.length && sections.at(-1).level >= level) sections.pop();
      sections.push({ level, ids: [slug, ...pending] });
      pending = [];
      return;
    }
    // Populated ancestor headings need no further body lines, but attachments still do.
    if (!sections.length && !pending.length) return;
    const visible = row.code ? row.line : row.line.replace(htmlTag, '').replace(/<填寫[^>]*>/g, '').trim();
    if (!visible || (!row.code && /^[\s|:_*#=>~-]+$/.test(visible))) return;
    for (const { ids } of sections) for (const id of ids) populated.add(id);
    sections.length = 0;
    for (const id of pending) populated.add(id);
    pending = [];
  });
  return { populated, attachments: attachments.finish() };
}
