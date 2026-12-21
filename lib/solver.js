// Точный решатель типовых задач ТПР.
// Зачем: маленькая локальная модель хорошо ПЕРЕПИСЫВАЕТ данные со скриншота,
// но ошибается в многошаговой арифметике. Поэтому модель отдаёт данные в JSON
// (блок ```calc), а считает этот код — детерминированно и без ошибок.

export class SolverError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SolverError';
  }
}

const MAX_SIZE = 15;

// ---------- Утилиты ----------

function validateMatrix(matrix, { square = false } = {}) {
  if (!Array.isArray(matrix) || matrix.length === 0) throw new SolverError('Матрица пустая');
  const cols = Array.isArray(matrix[0]) ? matrix[0].length : 0;
  if (cols === 0) throw new SolverError('Матрица пустая');
  if (matrix.length > MAX_SIZE || cols > MAX_SIZE) throw new SolverError(`Матрица больше ${MAX_SIZE}×${MAX_SIZE}`);
  const result = matrix.map((row, i) => {
    if (!Array.isArray(row) || row.length !== cols) throw new SolverError(`Строка ${i + 1}: другое число элементов`);
    return row.map((x, j) => {
      const n = typeof x === 'string' ? Number(x.replace(',', '.').replace('−', '-')) : x;
      if (typeof n !== 'number' || !Number.isFinite(n)) throw new SolverError(`Элемент [${i + 1}, ${j + 1}] не число`);
      return n;
    });
  });
  if (square && result.length !== cols) throw new SolverError(`Матрица не квадратная (${result.length}×${cols})`);
  return result;
}

// Убирает «хвосты» двоичной арифметики: 0.1 + 0.2 → 0.3
const clean = (x) => Math.round(x * 1e9) / 1e9;

export function fmt(x) {
  const v = clean(x);
  const s = Number.isInteger(v) ? String(v) : String(Math.round(v * 10000) / 10000);
  return s.replace('.', ',');
}

// Матрица моноширинным блоком с выравниванием — удобно переносить в поля ответа
export function matrixBlock(m) {
  const cells = m.map((row) => row.map(fmt));
  const width = Math.max(...cells.flat().map((s) => s.length));
  return '```\n' + cells.map((row) => row.map((s) => s.padStart(width)).join('  ')).join('\n') + '\n```';
}

// ---------- Задача о назначениях ----------

export function maxToMin(m) {
  const max = Math.max(...m.flat());
  return m.map((row) => row.map((x) => clean(max - x)));
}

export function rowReduce(m) {
  return m.map((row) => {
    const min = Math.min(...row);
    return row.map((x) => clean(x - min));
  });
}

export function colReduce(m) {
  const mins = m[0].map((_, j) => Math.min(...m.map((row) => row[j])));
  return m.map((row) => row.map((x, j) => clean(x - mins[j])));
}

// Венгерский алгоритм с потенциалами, O(n²·m), n ≤ m. Возвращает для каждой строки номер столбца.
function hungarianCore(a) {
  const n = a.length;
  const m = a[0].length;
  const u = new Array(n + 1).fill(0);
  const v = new Array(m + 1).fill(0);
  const p = new Array(m + 1).fill(0);   // p[j] — строка, назначенная столбцу j (1-based)
  const way = new Array(m + 1).fill(0);
  for (let i = 1; i <= n; i++) {
    p[0] = i;
    let j0 = 0;
    const minv = new Array(m + 1).fill(Infinity);
    const used = new Array(m + 1).fill(false);
    do {
      used[j0] = true;
      const i0 = p[j0];
      let delta = Infinity;
      let j1 = 0;
      for (let j = 1; j <= m; j++) {
        if (used[j]) continue;
        const cur = a[i0 - 1][j - 1] - u[i0] - v[j];
        if (cur < minv[j]) { minv[j] = cur; way[j] = j0; }
        if (minv[j] < delta) { delta = minv[j]; j1 = j; }
      }
      for (let j = 0; j <= m; j++) {
        if (used[j]) { u[p[j]] += delta; v[j] -= delta; } else { minv[j] -= delta; }
      }
      j0 = j1;
    } while (p[j0] !== 0);
    do {
      const j1 = way[j0];
      p[j0] = p[j1];
      j0 = j1;
    } while (j0);
  }
  const assign = new Array(n).fill(-1);
  for (let j = 1; j <= m; j++) if (p[j]) assign[p[j] - 1] = j - 1;
  return assign;
}

// Оптимальное назначение. goal: 'min' | 'max'. Прямоугольные матрицы допустимы.
export function solveAssignment(matrix, goal = 'min') {
  const m = validateMatrix(matrix);
  const cost = goal === 'max' ? m.map((row) => row.map((x) => -x)) : m;
  let pairs; // [строка, столбец]
  if (cost.length <= cost[0].length) {
    pairs = hungarianCore(cost).map((j, i) => [i, j]);
  } else {
    const t = cost[0].map((_, j) => cost.map((row) => row[j]));
    pairs = hungarianCore(t).map((i, j) => [i, j]).sort((x, y) => x[0] - y[0]);
  }
  const value = clean(pairs.reduce((s, [i, j]) => s + m[i][j], 0));
  return { pairs, value };
}

function assignmentAnswer(data) {
  const goal = data.goal === 'max' ? 'max' : 'min';
  const ask = data.ask || 'assignment';
  const square = ['row_reduction', 'col_reduction', 'max_transform'].includes(ask);
  const m = validateMatrix(data.matrix, { square });
  const base = goal === 'max' ? maxToMin(m) : m;

  switch (ask) {
    case 'max_transform':
      return `**Ответ:** матрица после преобразования на максимум (max − cᵢⱼ):\n${matrixBlock(maxToMin(m))}`;
    case 'row_reduction':
      return `**Ответ:** матрица после редукции по строкам:\n${matrixBlock(rowReduce(base))}`;
    case 'col_reduction':
      return `**Ответ:** матрица после редукции по строкам и столбцам:\n${matrixBlock(colReduce(rowReduce(base)))}`;
    case 'assignment_matrix':
    case 'assignment':
    case 'objective': {
      const { pairs, value } = solveAssignment(m, goal);
      const word = goal === 'max' ? 'максимальное' : 'минимальное';
      if (ask === 'objective') return `**Ответ:** ${word} значение целевой функции = ${fmt(value)}`;
      const line = pairs.map(([i, j]) => `${i + 1}→${j + 1}`).join(', ');
      let text = `**Ответ:** ${line}; ${word} значение целевой функции = ${fmt(value)}`;
      if (ask === 'assignment_matrix') {
        const x = m.map((row, i) => row.map((_, j) => (pairs.some(([a, b]) => a === i && b === j) ? 1 : 0)));
        text += `\n\nМатрица назначений:\n${matrixBlock(x)}`;
      }
      return text;
    }
    default:
      throw new SolverError(`Неизвестный вопрос для задачи о назначениях: ${ask}`);
  }
}

// ---------- Игра с природой ----------

const CRITERIA_NAMES = {
  wald: 'Вальд',
  maximax: 'Максимакс',
  savage: 'Сэвидж',
  hurwicz: 'Гурвиц',
  laplace: 'Лаплас',
  bayes: 'Байес'
};

// goal 'max' — матрица выигрышей, 'min' — матрица потерь.
export function natureCriteria(matrix, { goal = 'max', criteria, alpha, probs } = {}) {
  const m = validateMatrix(matrix);
  const gain = goal !== 'min';
  const better = gain ? Math.max : Math.min;   // «лучшее» значение показателя
  const best = (row) => (gain ? Math.max(...row) : Math.min(...row));
  const worst = (row) => (gain ? Math.min(...row) : Math.max(...row));
  const list = (criteria && criteria.length ? criteria : ['wald', 'maximax', 'savage', 'hurwicz', 'laplace'])
    .filter((c) => CRITERIA_NAMES[c]);
  if (!list.length) throw new SolverError('Не указаны критерии');

  const results = [];
  for (const c of list) {
    let scores;
    let pick = better;
    switch (c) {
      case 'wald': scores = m.map(worst); break;
      case 'maximax': scores = m.map(best); break;
      case 'laplace': scores = m.map((row) => clean(row.reduce((s, x) => s + x, 0) / row.length)); break;
      case 'hurwicz': {
        const a = Number(alpha);
        if (!Number.isFinite(a) || a < 0 || a > 1) throw new SolverError('Для критерия Гурвица нужен α от 0 до 1');
        // α — коэффициент оптимизма: вес «лучшего» исхода строки
        scores = m.map((row) => clean(a * best(row) + (1 - a) * worst(row)));
        break;
      }
      case 'bayes': {
        const p = Array.isArray(probs) ? probs.map(Number) : [];
        if (p.length !== m[0].length || p.some((x) => !Number.isFinite(x) || x < 0)) {
          throw new SolverError('Для критерия Байеса нужны вероятности для каждого состояния');
        }
        const sum = p.reduce((s, x) => s + x, 0);
        if (Math.abs(sum - 1) > 1e-6) throw new SolverError(`Сумма вероятностей = ${fmt(sum)}, а должна быть 1`);
        scores = m.map((row) => clean(row.reduce((s, x, j) => s + x * p[j], 0)));
        break;
      }
      case 'savage': {
        // Сожаление = насколько исход хуже лучшего в своём столбце
        const colBest = m[0].map((_, j) => better(...m.map((row) => row[j])));
        const regret = m.map((row) => row.map((x, j) => clean(Math.abs(colBest[j] - x))));
        scores = regret.map((row) => Math.max(...row));
        pick = Math.min;
        break;
      }
      default:
        continue;
    }
    const target = pick(...scores);
    const winners = scores.map((s, i) => (Math.abs(s - target) < 1e-9 ? i : -1)).filter((i) => i >= 0);
    results.push({ criterion: c, scores, value: target, winners });
  }
  return results;
}

function natureAnswer(data) {
  const results = natureCriteria(data.matrix, data);
  const lines = results.map(({ criterion, value, winners, scores }) => {
    const alts = winners.map((i) => `A${i + 1}`).join(', ');
    const all = scores.map((s, i) => `A${i + 1}: ${fmt(s)}`).join('; ');
    return `- **${CRITERIA_NAMES[criterion]}:** ${alts} (${fmt(value)}) — ${all}`;
  });
  return `**Ответ:**\n${lines.join('\n')}`;
}

// ---------- Матричная игра ----------

export function solveGame(matrix) {
  const m = validateMatrix(matrix);
  const rowMins = m.map((row) => Math.min(...row));
  const colMaxs = m[0].map((_, j) => Math.max(...m.map((row) => row[j])));
  const lower = Math.max(...rowMins);
  const upper = Math.min(...colMaxs);
  const saddles = [];
  m.forEach((row, i) => row.forEach((x, j) => {
    if (x === rowMins[i] && x === colMaxs[j]) saddles.push([i, j]);
  }));
  const res = { lower, upper, saddles };
  if (!saddles.length && m.length === 2 && m[0].length === 2) {
    const [[a, b], [c, d]] = m;
    const den = a + d - b - c;
    if (den !== 0) {
      res.mixed = { p: clean((d - c) / den), q: clean((d - b) / den), v: clean((a * d - b * c) / den) };
    }
  }
  return res;
}

function gameAnswer(data) {
  const { lower, upper, saddles, mixed } = solveGame(data.matrix);
  const parts = [`нижняя цена α = ${fmt(lower)}, верхняя цена β = ${fmt(upper)}`];
  if (saddles.length) {
    parts.push(`седловая точка: ${saddles.map(([i, j]) => `(A${i + 1}, B${j + 1})`).join(', ')}, цена игры v = ${fmt(lower)}`);
  } else {
    parts.push('седловой точки нет');
    if (mixed) {
      parts.push(`смешанные стратегии: P = (${fmt(mixed.p)}; ${fmt(1 - mixed.p)}), Q = (${fmt(mixed.q)}; ${fmt(1 - mixed.q)}), v = ${fmt(mixed.v)}`);
    }
  }
  return `**Ответ:** ${parts.join('; ')}`;
}

// ---------- Точка входа ----------

export function solveCalc(data) {
  if (!data || typeof data !== 'object') throw new SolverError('Нет данных для расчёта');
  switch (data.type) {
    case 'assignment': return assignmentAnswer(data);
    case 'nature': return natureAnswer(data);
    case 'game': return gameAnswer(data);
    default: throw new SolverError(`Неизвестный тип задачи: ${data.type}`);
  }
}

// Человекочитаемое описание того, что распознала модель, — для сверки со скриншотом
export function describeCalc(data) {
  const parts = [];
  const types = { assignment: 'задача о назначениях', nature: 'игра с природой', game: 'матричная игра' };
  parts.push(`Тип: ${types[data.type] || data.type}`);
  if (data.goal) parts.push(`цель: ${data.goal === 'max' ? 'максимум' : 'минимум'}`);
  const asks = {
    max_transform: 'преобразование на максимум',
    row_reduction: 'редукция по строкам',
    col_reduction: 'редукция по строкам и столбцам',
    assignment: 'оптимальное назначение',
    assignment_matrix: 'матрица назначений',
    objective: 'значение целевой функции'
  };
  if (data.ask) parts.push(`вопрос: ${asks[data.ask] || data.ask}`);
  if (data.alpha !== undefined) parts.push(`α = ${data.alpha}`);
  if (Array.isArray(data.probs)) parts.push(`вероятности: ${data.probs.join('; ')}`);
  if (Array.isArray(data.criteria)) parts.push(`критерии: ${data.criteria.join(', ')}`);
  let text = parts.join(' · ');
  try {
    text += `\n\nИсходная матрица:\n${matrixBlock(validateMatrix(data.matrix))}`;
  } catch {
    // матрица некорректна — описание без неё
  }
  return text;
}
