// Постобработка ответа в режиме «Кратко».
// Модель пишет как получится: с <think> или без, иногда только закрывающий </think>,
// иногда пересказывает условие. Поэтому поток не показывается по ходу, а разбирается целиком:
//   1) есть блок ```calc с данными → считаем решателем (точный ответ);
//   2) иначе берём текст после последнего </think>;
//   3) из него — с последней строки «Ответ:».

import { solveCalc, describeCalc, SolverError } from './solver.js';

const CALC_TYPES = new Set(['assignment', 'nature', 'game']);

// Модели иногда оставляют висячие запятые или одинарные кавычки — чиним мягко.
// Десятичные запятые НЕ трогаем: в [1,2,3] их не отличить от разделителей.
export function parseLooseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    const fixed = text
      .replace(/\/\/[^\n]*/g, '')           // комментарии
      .replace(/,\s*([}\]])/g, '$1')        // висячие запятые
      .replace(/'/g, '"');
    return JSON.parse(fixed);
  }
}

export function extractCalc(raw) {
  const blocks = [...String(raw).matchAll(/```\s*(?:calc|json)?\s*\n?([\s\S]*?)```/gi)];
  for (let k = blocks.length - 1; k >= 0; k--) {
    const body = blocks[k][1].trim();
    if (!body.startsWith('{')) continue;
    try {
      const data = parseLooseJson(body);
      if (data && CALC_TYPES.has(data.type)) return data;
    } catch {
      // не JSON — пробуем предыдущий блок
    }
  }
  return null;
}

function lastAnswerIndex(text) {
  let idx = -1;
  for (const m of text.matchAll(/\*{0,2}Ответ\*{0,2}\s*:/gi)) idx = m.index;
  return idx;
}

function stripCalcBlocks(text) {
  return text.replace(/```\s*(?:calc|json)[\s\S]*?```/gi, '').trim();
}

// → { text, details } ; text пустой, если ответа нет
export function finalizeShortAnswer(raw) {
  const source = String(raw || '');

  const calc = extractCalc(source);
  if (calc) {
    try {
      return {
        text: solveCalc(calc),
        details: `${describeCalc(calc)}\n\n_Числа посчитаны программой по данным, которые распознала модель. Если матрица выше не совпадает со скриншотом — ответ неверен._`,
        solved: true
      };
    } catch (err) {
      const reason = err instanceof SolverError ? err.message : 'ошибка расчёта';
      // Падаем на ответ модели, но честно предупреждаем
      const fallback = finalizeModelText(source);
      return {
        text: fallback || '**Ответ:** не удалось посчитать',
        details: `Не удалось выполнить точный расчёт: ${reason}.\n\n${describeCalc(calc)}`,
        solved: false
      };
    }
  }
  return { text: finalizeModelText(source), details: null, solved: false };
}

function finalizeModelText(source) {
  let visible = source;
  const close = source.lastIndexOf('</think>');
  if (close >= 0) {
    visible = source.slice(close + '</think>'.length);
  } else if (source.includes('<think>')) {
    visible = ''; // блок не закрыт — видимой части нет
  }
  visible = stripCalcBlocks(visible.replace(/<\/?think>/g, ''));

  const hidden = close >= 0 ? source.slice(0, close) : source;
  let idx = lastAnswerIndex(visible);
  if (idx >= 0) return visible.slice(idx).trim();
  if (visible.trim()) return visible.trim();

  // Видимой части нет — ищем «Ответ:» в рассуждениях
  const h = hidden.replace(/<\/?think>/g, '');
  idx = lastAnswerIndex(h);
  return idx >= 0 ? stripCalcBlocks(h.slice(idx)) : '';
}
