// База знаний: лекции и решённые задачи пользователя.
// Это RAG без внешних сервисов: текст режется на фрагменты, на каждый вопрос
// находятся самые похожие фрагменты (BM25) и подкладываются модели в запрос.
// Почему BM25, а не эмбеддинги: не нужна отдельная модель в LM Studio, поиск мгновенный,
// а для учебных текстов с устойчивой терминологией («критерий Сэвиджа», «седловая точка»)
// совпадение по словам работает хорошо.

export const KB_KEYS = Object.freeze({
  DOCS: 'kb:docs' // [{ id, name, pages, chunks, chars, addedAt }]
});
export const kbDocKey = (id) => `kb:doc:${id}`; // [{ p: страница, t: текст }]

export const KB_LIMITS = Object.freeze({
  CHUNK_CHARS: 900,     // ≈ 360 токенов кириллицы
  CHUNK_OVERLAP: 150,   // перекрытие, чтобы определение не разрезалось пополам
  TOP_K: 3,
  MAX_TOKENS: 1200,     // сколько контекста модели отдаём под фрагменты
  MIN_SCORE: 1.5        // ниже — фрагмент считаем нерелевантным и не подкладываем
});

// ---------- Текст → термины ----------

const STOPWORDS = new Set((
  'и в во не что он на я с со как а то все она так его но да ты к у же вы за бы по только ее мне было вот от меня ' +
  'еще нет о из ему теперь когда даже ну вдруг ли если уже или ни быть был него до вас нибудь опять уж вам ведь там ' +
  'потом себя ничего ей может они тут где есть надо ней для мы тебя их чем была сам чтоб без будто чего раз тоже себе ' +
  'под будет ж тогда кто этот того потому этого какой совсем ним здесь этом один почти мой тем чтобы нее сейчас были ' +
  'куда зачем всех никогда можно при наконец два об другой хоть после над больше тот через эти нас про всего них какая ' +
  'много разве три эту моя впрочем хорошо свою этой перед иногда лучше чуть том нельзя такой им более всегда конечно всю ' +
  'между это также которые который которая которое является являются такое такая такие каков какова каково какие что-то the of and to in is'
).split(' '));

// Окончания, от длинных к коротким. Это не полноценный стеммер Портера,
// а «лёгкий»: его достаточно, чтобы «критерия», «критерии», «критерий» совпали.
const ENDINGS = [
  'иями', 'ями', 'ами', 'ией', 'иям', 'ием', 'иях', 'ого', 'его', 'ему', 'ому', 'ыми', 'ими', 'ешь', 'ете', 'ить', 'ать',
  'ять', 'еть', 'уть', 'ая', 'яя', 'ое', 'ее', 'ие', 'ые', 'ой', 'ей', 'ий', 'ый', 'ом', 'ем', 'ам', 'ям', 'ах', 'ях',
  'ов', 'ев', 'ии', 'ию', 'ью', 'ия', 'ья', 'ую', 'юю', 'ит', 'ят', 'ут', 'ют', 'ет', 'ть', 'а', 'я', 'о', 'е', 'и', 'ы', 'у', 'ю', 'ь', 'й'
];

export function stem(word) {
  if (!/[а-я]/.test(word) || word.length <= 3) return word;
  for (const end of ENDINGS) {
    if (word.endsWith(end) && word.length - end.length >= 3) return word.slice(0, -end.length);
  }
  return word;
}

export function tokenize(text) {
  const words = String(text).toLowerCase().replace(/ё/g, 'е').match(/[a-zа-я0-9]+/g) || [];
  const out = [];
  for (const w of words) {
    if (w.length < 2 || STOPWORDS.has(w) || /^\d+$/.test(w)) continue;
    out.push(stem(w));
  }
  return out;
}

// ---------- Нарезка на фрагменты ----------

// Нормализация текста страницы PDF: склейка переносов, лишние пробелы
export function normalizePageText(text) {
  return String(text)
    .replace(/­/g, '')                       // мягкий перенос
    .replace(/([а-яёa-z])-\s*\n\s*([а-яёa-z])/gi, '$1$2') // «приня-\nтия» → «принятия»
    .replace(/[ \t ]+/g, ' ')
    .replace(/\s*\n\s*/g, '\n')
    .replace(/\n{2,}/g, '\n')
    .trim();
}

// pages: [{ page, text }] → [{ p, t }]
export function chunkPages(pages, size = KB_LIMITS.CHUNK_CHARS, overlap = KB_LIMITS.CHUNK_OVERLAP) {
  const chunks = [];
  for (const { page, text } of pages) {
    const t = normalizePageText(text).replace(/\n/g, ' ');
    if (t.length < 20) continue;
    let start = 0;
    while (start < t.length) {
      let end = Math.min(t.length, start + size);
      if (end < t.length) {
        // Режем по концу предложения в последних 250 символах, если получится
        const window = t.slice(start + size - 250, end);
        const cut = Math.max(window.lastIndexOf('. '), window.lastIndexOf('! '), window.lastIndexOf('? '), window.lastIndexOf('; '));
        if (cut > 0) end = start + size - 250 + cut + 1;
      }
      const piece = t.slice(start, end).trim();
      if (piece.length >= 20) chunks.push({ p: page, t: piece });
      if (end >= t.length) break;
      start = Math.max(end - overlap, start + 1);
    }
  }
  return chunks;
}

// ---------- Индекс и поиск (BM25) ----------

// docs: [{ id, name, chunks: [{p, t}] }]
export function buildIndex(docs) {
  const items = [];
  const df = new Map();
  for (const doc of docs) {
    for (const ch of doc.chunks) {
      const terms = tokenize(ch.t);
      const tf = new Map();
      for (const term of terms) tf.set(term, (tf.get(term) || 0) + 1);
      for (const term of tf.keys()) df.set(term, (df.get(term) || 0) + 1);
      items.push({ docId: doc.id, name: doc.name, p: ch.p, t: ch.t, tf, len: terms.length });
    }
  }
  const avgdl = items.reduce((s, x) => s + x.len, 0) / (items.length || 1);
  return { items, df, avgdl, N: items.length };
}

export function search(index, query, k = KB_LIMITS.TOP_K, minScore = KB_LIMITS.MIN_SCORE) {
  if (!index || !index.N) return [];
  const qTerms = [...new Set(tokenize(query))].slice(0, 80);
  if (!qTerms.length) return [];
  const K1 = 1.2;
  const B = 0.75;
  const scored = [];
  for (const it of index.items) {
    let score = 0;
    for (const term of qTerms) {
      const f = it.tf.get(term);
      if (!f) continue;
      const n = index.df.get(term);
      const idf = Math.log(1 + (index.N - n + 0.5) / (n + 0.5));
      score += idf * (f * (K1 + 1)) / (f + K1 * (1 - B + B * (it.len / index.avgdl)));
    }
    if (score >= minScore) scored.push({ ...it, score });
  }
  scored.sort((a, b) => b.score - a.score);

  // Соседние фрагменты одной страницы почти дублируют друг друга — берём один
  const result = [];
  for (const it of scored) {
    if (result.some((r) => r.docId === it.docId && r.p === it.p && overlapRatio(r.t, it.t) > 0.3)) continue;
    result.push(it);
    if (result.length >= k) break;
  }
  return result.map(({ docId, name, p, t, score }) => ({ docId, name, p, t, score }));
}

function overlapRatio(a, b) {
  const A = new Set(tokenize(a));
  const Bs = tokenize(b);
  if (!Bs.length) return 0;
  return Bs.filter((x) => A.has(x)).length / Bs.length;
}

// Блок для подстановки в запрос модели. Обрезается по бюджету токенов.
export function formatContext(hits, maxTokens = KB_LIMITS.MAX_TOKENS, charsPerToken = 2.5) {
  const parts = [];
  let used = 0;
  hits.forEach((h, i) => {
    const piece = `[${i + 1}] «${h.name}», стр. ${h.p}:\n${h.t}`;
    const cost = Math.ceil(piece.length / charsPerToken);
    if (used + cost > maxTokens) return;
    parts.push(piece);
    used += cost;
  });
  if (!parts.length) return { text: '', used: [] };
  const used_ = hits.slice(0, parts.length);
  return {
    text: 'Материалы из базы знаний (лекции и решённые задачи пользователя):\n\n' + parts.join('\n\n'),
    used: used_
  };
}

export function formatSources(hits) {
  return hits.map((h, i) => `[${i + 1}] «${h.name}», стр. ${h.p}`).join('\n');
}
