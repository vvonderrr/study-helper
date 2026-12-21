// Ответы на вопросы теста прямо на странице: промпт, сборка запроса и разбор ответа модели.
// Модель получает ТЕКСТ вопросов (не скриншот), поэтому подходит и текстовая модель без vision,
// например бесплатная qwen-plus-character.

import { parseLooseJson } from './answer.js';

export const PAGE_PROMPT = `Ты решаешь вопросы учебного теста по теории принятия решений (ТПР) и смежным темам: исследование операций, теория игр, критерии принятия решений в условиях неопределённости, задача о назначениях, многокритериальный выбор, экспертные оценки.

Тебе дан список вопросов с пронумерованными вариантами. Для КАЖДОГО вопроса выбери ответ.
Если нужен расчёт — посчитай коротко и аккуратно (таблицы даны строками, ячейки разделены табуляцией; десятичный разделитель может быть запятой).

В САМОМ КОНЦЕ выведи ровно один блок json (если тебя просят отвечать только JSON — выведи только этот объект, без \`\`\`):
\`\`\`json
{"answers":[{"n":1,"options":[2],"sure":true},{"n":2,"options":[1,3],"sure":false},{"n":3,"value":"текст варианта","sure":true}]}
\`\`\`
Правила блока:
- "n" — номер вопроса из списка.
- Тип «один ответ»: "options" — ровно один номер варианта.
- Тип «несколько ответов»: "options" — номера ВСЕХ верных вариантов.
- Тип «выбор из списка»: "value" — точный текст выбранного варианта из списка.
- Тип «ввод ответа»: "value" — короткий ответ (число или слово), без пояснений.
- "sure": false, если не уверен в ответе.
- Не пропускай вопросы. Ничего не пиши после блока json.`;

const KIND_LABEL = {
  single: 'один ответ',
  multi: 'несколько ответов',
  select: 'выбор из списка',
  text: 'ввод ответа'
};

export function formatQuestions(questions) {
  return questions
    .map((q, i) => {
      // Несколько полей одного условия: условие пишем один раз, дальше — ссылка на него (экономия токенов)
      const prev = i > 0 ? questions[i - 1] : null;
      const sameCtx = q.ctx && prev?.ctx === q.ctx;
      const body = sameCtx
        ? `(то же условие, что в вопросе ${firstWithCtx(questions, i).n}) ${q.ask}`
        : q.text || '(текст вопроса не найден — ориентируйся на варианты)';
      const head = `Вопрос ${q.n} (${KIND_LABEL[q.kind] || q.kind}):\n${body}`;
      if (!q.options?.length) return head;
      return `${head}\nВарианты:\n${q.options.map((o, k) => `${k + 1}) ${o}`).join('\n')}`;
    })
    .join('\n\n');
}

function firstWithCtx(questions, i) {
  let k = i;
  while (k > 0 && questions[k - 1].ctx === questions[i].ctx) k--;
  return questions[k];
}

// Обрезает список вопросов под бюджет символов: лучше честно решить первые N, чем переполнить контекст
export function fitQuestions(questions, maxChars) {
  const kept = [];
  let used = 0;
  for (const q of questions) {
    const cost = formatQuestions([q]).length + 2;
    if (kept.length && used + cost > maxChars) break;
    kept.push(q);
    used += cost;
  }
  return kept;
}

const norm = (s) => String(s ?? '').toLowerCase().replace(/ё/g, 'е').replace(/[\s.,;:!?«»"'()]+/g, ' ').trim();

// Достаёт список ответов из того, что прислала модель. Понимает:
// ```json {...}``` блок, «голый» JSON (режим json_object у DeepSeek), {"answers": [...]},
// просто массив, а также объект с другим ключом-массивом ({"ответы": [...]}, {"result": [...]}).
function extractList(data) {
  if (Array.isArray(data)) return data;
  if (!data || typeof data !== 'object') return null;
  if (Array.isArray(data.answers)) return data.answers;
  // Один ответ без обёртки: {"n":1,"options":[2]}
  if ('n' in data && ('options' in data || 'value' in data || 'answer' in data)) return [data];
  const arr = Object.values(data).find((v) => Array.isArray(v) && v.some((x) => x && typeof x === 'object'));
  return arr || null;
}

function findJsonBlock(raw) {
  const text = String(raw ?? '');
  // Рассуждения thinking-моделей отбрасываем: в них бывают черновые json
  const tail = (text.includes('</think>') ? text.slice(text.lastIndexOf('</think>') + 8) : text).trim();
  const candidates = [...tail.matchAll(/```\s*(?:json)?\s*\n?([\s\S]*?)```/gi)].map((m) => m[1].trim());
  // Весь ответ целиком — режим JSON-вывода, без кавычек ```
  candidates.push(tail);
  // Последний объект, начинающийся с "answers" (допускаем пробелы и переносы)
  const re = /\{\s*"answers"\s*:/g;
  let m;
  let lastAt = -1;
  while ((m = re.exec(tail))) lastAt = m.index;
  if (lastAt >= 0) candidates.push(tail.slice(lastAt, tail.lastIndexOf('}') + 1));
  // Самый внешний {...} или [...] в тексте
  const first = tail.search(/[[{]/);
  if (first >= 0) candidates.push(tail.slice(first, Math.max(tail.lastIndexOf('}'), tail.lastIndexOf(']')) + 1));

  for (let k = candidates.length - 1; k >= 0; k--) {
    try {
      const list = extractList(parseLooseJson(candidates[k]));
      if (list?.length) return list;
    } catch {
      // пробуем следующий кандидат
    }
  }
  return null;
}

// Приводит ответ модели к виду, который понимает подсветка, и выкидывает всё несуразное
export function parsePageAnswer(raw, questions) {
  const list = findJsonBlock(raw);
  if (!list) return null;
  const byN = new Map(questions.map((q) => [q.n, q]));
  const result = [];
  for (const item of list) {
    const q = byN.get(Number(item?.n));
    if (!q || result.some((r) => r.n === q.n)) continue;
    const sure = item.sure !== false;

    if (q.kind === 'single' || q.kind === 'multi') {
      let opts = item.options ?? item.option ?? item.answer;
      if (!Array.isArray(opts)) opts = [opts];
      let nums = opts
        .map((o) => (typeof o === 'string' && !/^\s*\d+\s*$/.test(o) ? matchOption(q.options, o) : Number(o)))
        .filter((o) => Number.isInteger(o) && o >= 1 && o <= q.options.length);
      nums = [...new Set(nums)];
      // Буква вместо номера (а, б, в / a, b, c)
      if (!nums.length && typeof opts[0] === 'string') nums = letterIndex(opts[0], q.options.length);
      if (q.kind === 'single') nums = nums.slice(0, 1);
      if (nums.length) result.push({ n: q.n, options: nums, sure });
      continue;
    }

    const value = String(item.value ?? item.answer ?? '').trim();
    if (!value) continue;
    if (q.kind === 'select') {
      const idx = /^\d+$/.test(value) && Number(value) <= q.options.length ? Number(value) : matchOption(q.options, value);
      if (idx) result.push({ n: q.n, value: q.options[idx - 1], sure });
      continue;
    }
    result.push({ n: q.n, value: value.slice(0, 200), sure });
  }
  return result;
}

function matchOption(options, value) {
  const v = norm(value);
  if (!v) return null;
  let i = options.findIndex((o) => norm(o) === v);
  // Частичное совпадение — только для осмысленных строк, иначе «б» совпадёт с любым вариантом
  if (i < 0 && v.length >= 3) i = options.findIndex((o) => norm(o).length >= 3 && (norm(o).includes(v) || v.includes(norm(o))));
  return i >= 0 ? i + 1 : null;
}

function letterIndex(s, count) {
  const ch = norm(s).charAt(0);
  const ru = 'абвгдежзик'.indexOf(ch);
  const en = 'abcdefghij'.indexOf(ch);
  const i = ru >= 0 ? ru : en;
  return i >= 0 && i < count ? [i + 1] : [];
}

// Короткая сводка для popup: «3 → 2) Критерий Вальда»
export function summarize(questions, answers) {
  const byN = new Map(answers.map((a) => [a.n, a]));
  return questions.map((q) => {
    const a = byN.get(q.n);
    let text = '—';
    if (a?.options) text = a.options.map((o) => `${o}) ${q.options[o - 1]}`).join('; ');
    else if (a?.value) text = a.value;
    return { n: q.n, q: (q.label || shortTitle(q)).slice(0, 90), a: text, sure: a ? a.sure : null };
  });
}

// Заголовок для списка: у сопоставления — сама строка, иначе первая содержательная строка вопроса
function shortTitle(q) {
  const lines = q.text.split('\n').map((l) => l.trim()).filter(Boolean);
  const row = lines.find((l) => l.startsWith('Строка:'));
  if (q.kind === 'select' && row) return row.replace(/^Строка:\s*/, '');
  return lines.find((l) => l.length >= 15) || lines[0] || `Вопрос ${q.n}`;
}
