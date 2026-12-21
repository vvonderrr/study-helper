// Минимальный безопасный Markdown-рендерер (CSP MV3 запрещает удалённые скрипты,
// а тащить библиотеку ради таблиц и списков избыточно).
// Безопасность: ВЕСЬ текст сначала экранируется, затем добавляются только наши теги.
// Ссылки — только http(s).

export function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

function inline(text) {
  // Код прячем в плейсхолдеры, чтобы внутри него не срабатывали * и _
  const codes = [];
  let t = text.replace(/`([^`]+)`/g, (_, c) => {
    codes.push(c);
    return `\u0000${codes.length - 1}\u0000`;
  });
  t = t.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
  t = t.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  t = t.replace(/__([^_]+)__/g, '<strong>$1</strong>');
  t = t.replace(/(^|[^*\w])\*([^*\s][^*]*?)\*(?![*\w])/g, '$1<em>$2</em>');
  t = t.replace(/(^|[\s(])_([^_\s][^_]*?)_(?=[\s.,;:!?)]|$)/g, '$1<em>$2</em>');
  t = t.replace(/~~([^~]+)~~/g, '<del>$1</del>');
  t = t.replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${codes[Number(i)]}</code>`);
  return t;
}

const RE = {
  fence: /^\s*```/,
  heading: /^(#{1,6})\s+(.*)$/,
  hr: /^\s*([-*_])(\s*\1){2,}\s*$/,
  quote: /^\s*&gt;\s?/,
  ul: /^(\s*)[-*+]\s+(.*)$/,
  ol: /^(\s*)(\d+)[.)]\s+(.*)$/,
  tableSep: /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/
};

const isTableStart = (line, next) => line.includes('|') && next !== undefined && RE.tableSep.test(next);

function isBlockStart(line, next) {
  return RE.fence.test(line) || RE.heading.test(line) || RE.hr.test(line) || RE.quote.test(line) ||
    RE.ul.test(line) || RE.ol.test(line) || isTableStart(line, next);
}

function splitRow(line) {
  return line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
}

function renderTable(lines, start) {
  const header = splitRow(lines[start]);
  const aligns = splitRow(lines[start + 1]).map((c) =>
    c.startsWith(':') && c.endsWith(':') ? 'center' : c.endsWith(':') ? 'right' : c.startsWith(':') ? 'left' : '');
  let i = start + 2;
  const rows = [];
  while (i < lines.length && lines[i].includes('|') && lines[i].trim()) rows.push(splitRow(lines[i++]));
  const cell = (tag, c, idx) => `<${tag}${aligns[idx] ? ` style="text-align:${aligns[idx]}"` : ''}>${inline(c)}</${tag}>`;
  const thead = `<tr>${header.map((c, idx) => cell('th', c, idx)).join('')}</tr>`;
  const tbody = rows.map((r) => `<tr>${header.map((_, idx) => cell('td', r[idx] ?? '', idx)).join('')}</tr>`).join('');
  return { html: `<div class="table-wrap"><table><thead>${thead}</thead><tbody>${tbody}</tbody></table></div>`, next: i };
}

function renderList(lines, start) {
  const ordered = RE.ol.test(lines[start]);
  const re = ordered ? RE.ol : RE.ul;
  const items = [];
  let i = start;
  const startNum = ordered ? Number(lines[start].match(RE.ol)[2]) : 1;
  while (i < lines.length) {
    const line = lines[i];
    const m = line.match(re);
    if (m) {
      const indent = m[1].length;
      items.push({ level: indent >= 4 ? 2 : indent >= 2 ? 1 : 0, text: ordered ? m[3] : m[2] });
      i++;
    } else if (line.trim() && /^\s{2,}/.test(line) && items.length && !RE.ul.test(line) && !RE.ol.test(line)) {
      items[items.length - 1].text += `<br>${line.trim()}`; // продолжение пункта
      i++;
    } else {
      break;
    }
  }
  const tag = ordered ? 'ol' : 'ul';
  const startAttr = ordered && startNum !== 1 ? ` start="${startNum}"` : '';
  const lis = items.map((it) => `<li${it.level ? ` class="lvl${it.level}"` : ''}>${inline(it.text)}</li>`).join('');
  return { html: `<${tag}${startAttr}>${lis}</${tag}>`, next: i };
}

function renderBlocks(lines) {
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const next = lines[i + 1];

    if (RE.fence.test(line)) {
      const buf = [];
      i++;
      while (i < lines.length && !RE.fence.test(lines[i])) buf.push(lines[i++]);
      i++; // закрывающий ``` (или конец текста — при стриминге блок ещё не закрыт)
      out.push(`<pre><code>${buf.join('\n')}</code></pre>`);
      continue;
    }
    if (!line.trim()) { i++; continue; }

    const h = line.match(RE.heading);
    if (h) {
      const level = Math.min(h[1].length + 2, 6); // в маленьком popup # → h3
      out.push(`<h${level}>${inline(h[2])}</h${level}>`);
      i++;
      continue;
    }
    if (RE.hr.test(line)) { out.push('<hr>'); i++; continue; }
    if (isTableStart(line, next)) {
      const t = renderTable(lines, i);
      out.push(t.html);
      i = t.next;
      continue;
    }
    if (RE.quote.test(line)) {
      const buf = [];
      while (i < lines.length && RE.quote.test(lines[i])) buf.push(lines[i++].replace(RE.quote, ''));
      out.push(`<blockquote>${renderBlocks(buf)}</blockquote>`);
      continue;
    }
    if (RE.ul.test(line) || RE.ol.test(line)) {
      const l = renderList(lines, i);
      out.push(l.html);
      i = l.next;
      continue;
    }
    const buf = [line];
    i++;
    while (i < lines.length && lines[i].trim() && !isBlockStart(lines[i], lines[i + 1])) buf.push(lines[i++]);
    out.push(`<p>${buf.map(inline).join('<br>')}</p>`);
  }
  return out.join('');
}

export function renderMarkdown(src) {
  const lines = escapeHtml(src ?? '').replace(/\r\n?/g, '\n').split('\n');
  return renderBlocks(lines);
}
