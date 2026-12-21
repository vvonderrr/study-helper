// Скрипт страницы: находит вопросы теста и подсвечивает ответы.
// Встраивается через chrome.scripting.executeScript только по нажатию пользователя (activeTab),
// поэтому постоянного доступа ко всем сайтам расширению не нужно.
// Повторная вставка безопасна: всё живёт в одном объекте globalThis.__tprPage.
// На странице НИЧЕГО не выбирается и не нажимается — только рамка и подсказка рядом с вариантом.

(() => {
  if (globalThis.__tprPage) return;

  const ATTR_Q = 'data-tpr-q';     // контейнер вопроса
  const ATTR_O = 'data-tpr-o';     // элемент варианта: "<q>:<o>"
  const ATTR_UI = 'data-tpr-ui';   // наши значки — не попадают в текст вопроса
  const STYLE_ID = 'tpr-page-style';

  const MAX_QUESTIONS = 40;
  const MAX_Q_TEXT = 1500;     // символов текста на вопрос
  const MAX_OPT_TEXT = 300;    // символов на вариант

  // Варианты Moodle «Очистить мой выбор» и пустые плейсхолдеры select — не ответы
  const JUNK_OPTION = /^(очистить мой выбор|clear my choice|выберите\.*|choose\.*|-+)$/i;
  // Служебная шапка вопроса Moodle (номер, баллы, флажок)
  const QUESTION_CONTAINERS = '.que, .question, [data-question], [data-qid], fieldset, [role="radiogroup"], [role="group"], .form-group';
  const QUESTION_TEXT = '.qtext, .question-text, .questiontext, [class*="question-text"], [class*="questionText"], legend';
  const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'BUTTON', 'SELECT', 'TEXTAREA', 'OPTION']);
  const BLOCK = /^(P|DIV|LI|UL|OL|TR|TABLE|TBODY|THEAD|H[1-6]|SECTION|ARTICLE|FIELDSET|LEGEND|LABEL|BLOCKQUOTE|PRE|DL|DT|DD)$/;

  // ---------- Текст из DOM ----------
  // innerText у клонов не работает (нет раскладки), а textContent склеивает ячейки таблиц.
  // Поэтому свой обход: блоки → перенос строки, ячейки → табуляция, картинки → alt, формулы → aria-label.
  // marks: Map(поле → '[поле 1]') — поле ввода/списка заменяется меткой прямо в тексте,
  // чтобы модель видела, к какому месту условия относится каждое поле
  function nodeText(root, skip = null, marks = null) {
    const out = [];
    const walk = (node) => {
      if (node.nodeType === Node.TEXT_NODE) {
        out.push(node.nodeValue);
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return;
      const el = /** @type {Element} */ (node);
      if (marks?.has(el)) {
        out.push(` ${marks.get(el)} `);
        return;
      }
      if (skip?.has(el) || el.hasAttribute(ATTR_UI) || SKIP_TAGS.has(el.tagName.toUpperCase())) return;
      if (el.matches('.accesshide, .sr-only, .visually-hidden, [aria-hidden="true"]:not(mjx-container)')) return;
      if (el.tagName === 'INPUT') return;
      // Формулы MathJax: в разметке есть исходник TeX или подпись для скринридеров
      if (el.matches('mjx-container, .MathJax, .MathJax_Display')) {
        const tex = el.nextElementSibling?.matches('script[type^="math/tex"]') ? el.nextElementSibling.textContent : null;
        const label = tex || el.getAttribute('aria-label') || el.querySelector('annotation[encoding*="tex"]')?.textContent || el.textContent;
        out.push(` ${label} `);
        return;
      }
      if (el.matches('.MathJax_Preview')) return;
      if (el.tagName === 'IMG') {
        const alt = el.getAttribute('alt') || el.getAttribute('title');
        if (alt) out.push(` [${alt}] `);
        return;
      }
      if (el.tagName === 'BR') {
        out.push('\n');
        return;
      }
      // Индексы и степени: max<sub>i</sub> → max_i, x<sup>2</sup> → x^2
      if (el.tagName === 'SUB' || el.tagName === 'SUP') {
        out.push(el.tagName === 'SUB' ? '_' : '^');
        for (const child of el.childNodes) walk(child);
        out.push(' ');
        return;
      }
      const block = BLOCK.test(el.tagName);
      if (block) out.push('\n');
      for (const child of el.childNodes) walk(child);
      if (el.tagName === 'TD' || el.tagName === 'TH') out.push('\t');
      if (block) out.push('\n');
    };
    walk(root);
    return out
      .join('')
      .replace(/[ \u00a0]+/g, ' ')
      .replace(/ *\t */g, '\t')
      .replace(/ *\n */g, '\n')
      .replace(/\n{2,}/g, '\n')
      .trim();
  }

  const clip = (s, n) => (s.length > n ? `${s.slice(0, n)}…` : s);

  function isVisible(el) {
    if (!(el instanceof Element)) return false;
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
    // Сами radio в Moodle и в кастомных темах часто скрыты (opacity 0, 1×1 px) — смотрим и на подпись
    const rect = el.getBoundingClientRect();
    return rect.width > 0 || rect.height > 0 || el.getClientRects().length > 0;
  }

  // ---------- Варианты ответа ----------

  function labelFor(input) {
    if (input.labels?.length) return input.labels[0];
    const ids = input.getAttribute('aria-labelledby');
    if (ids) {
      const el = document.getElementById(ids.split(/\s+/)[0]);
      if (el) return el;
    }
    // Moodle 4: <input> + <div data-region="answer-label"> внутри общего <div class="r0">
    const parent = input.parentElement;
    const sibling = parent?.querySelector('[data-region="answer-label"], .flex-fill, label');
    if (sibling && sibling !== input) return sibling;
    return parent;
  }

  // Элемент, вокруг которого рисуется рамка: строка варианта целиком
  function highlightTarget(input, label) {
    const row = input.closest('.r0, .r1, li, tr, [role="radio"], [role="checkbox"]');
    if (row && row.contains(label)) return row;
    if (label?.contains(input)) return label;
    if (label && input.parentElement?.contains(label)) return input.parentElement;
    return label || input.parentElement || input;
  }

  function optionText(input, label) {
    const fromLabel = label ? nodeText(label) : '';
    return clip(fromLabel || input.value || '', MAX_OPT_TEXT);
  }

  // ---------- Группировка в вопросы ----------

  // Сначала явный блок вопроса (Moodle .que), а уже потом более мелкие fieldset/group:
  // в Moodle варианты лежат в <fieldset class="ablock"> внутри .que, и текст вопроса — снаружи fieldset
  function containerOf(el) {
    return el.closest('.que, .question, [data-question], [data-qid]') || el.closest(QUESTION_CONTAINERS);
  }

  // Ближайший общий предок набора элементов
  function commonAncestor(els) {
    let node = els[0]?.parentElement;
    while (node && !els.every((e) => node.contains(e))) node = node.parentElement;
    return node || document.body;
  }

  function questionText(container, optionEls) {
    const explicit = container.querySelector(QUESTION_TEXT);
    if (explicit && nodeText(explicit)) return clip(nodeText(explicit), MAX_Q_TEXT);
    // Нет явного блока с текстом — берём текст контейнера без вариантов и служебной шапки Moodle
    const skip = new Set(optionEls);
    container.querySelectorAll('.info, .im-controls, .submitbtns, .outcome, .validationerror').forEach((e) => skip.add(e));
    let text = nodeText(container, skip);
    // Ни шапки, ни текста внутри (вопрос стоит перед группой) — смотрим на предыдущий блок
    if (text.length < 10) {
      let prev = container.previousElementSibling;
      while (prev && !nodeText(prev)) prev = prev.previousElementSibling;
      if (prev) text = `${nodeText(prev)}\n${text}`.trim();
    }
    return clip(text, MAX_Q_TEXT);
  }

  function scan() {
    clear();
    const inputs = [...document.querySelectorAll('input[type="radio"], input[type="checkbox"], select, input[type="text"], input[type="number"], input:not([type]), textarea')]
      .filter((el) => !el.closest(`[${ATTR_UI}]`))
      // Служебные элементы Moodle внутри вопроса: флажок «Отметить вопрос», кнопки проверки
      .filter((el) => !el.closest('.info, .questionflag, .im-controls, .submitbtns, .questionflagcheckbox'))
      .filter((el) => !el.disabled || el.type === 'radio' || el.type === 'checkbox') // в режиме просмотра Moodle radio тоже disabled — их всё равно показываем
      .filter((el) => isVisible(el) || isVisible(labelFor(el)))
      // Поиск по сайту, логин и т. п. — не вопросы
      .filter((el) => !el.closest('header, nav, [role="search"], [role="navigation"], .navbar, #page-header, form[action*="search"]'));

    // 1) Группы: контейнер вопроса, если он есть; иначе radio — по name, checkbox — по name без хвостовых цифр
    const groups = new Map();
    for (const el of inputs) {
      let key = containerOf(el);
      if (!key) {
        if (el.type === 'radio' && el.name) key = `radio:${el.name}`;
        else if (el.type === 'checkbox' && el.name) key = `cb:${el.name.replace(/[\d_\-[\]]+$/, '')}`;
        else key = el;
      }
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(el);
    }

    const questions = [];
    for (const [key, els] of groups) {
      if (questions.length >= MAX_QUESTIONS) break;
      const container = key instanceof Element && !(key instanceof HTMLInputElement) && key.tagName !== 'SELECT' && key.tagName !== 'TEXTAREA'
        ? key
        : commonAncestor(els.length > 1 ? els : [els[0].parentElement || els[0]]);

      const choices = els.filter((e) => e.type === 'radio' || e.type === 'checkbox');
      const selects = els.filter((e) => e.tagName === 'SELECT');
      const texts = els.filter((e) => e.tagName === 'TEXTAREA' || (e.tagName === 'INPUT' && !['radio', 'checkbox'].includes(e.type)));

      const optionEls = [];
      const base = questionText(container, choices.map((c) => highlightTarget(c, labelFor(c))));

      if (choices.length) {
        const n = questions.length + 1;
        const options = [];
        for (const input of choices) {
          const label = labelFor(input);
          const text = optionText(input, label);
          if (!text || JUNK_OPTION.test(text)) continue;
          const target = highlightTarget(input, label);
          target.setAttribute(ATTR_O, `${n}:${options.length + 1}`);
          optionEls.push(target);
          options.push(text);
        }
        if (options.length >= 2) {
          container.setAttribute(ATTR_Q, String(n));
          const multi = choices.some((c) => c.type === 'checkbox');
          questions.push({ n, kind: multi ? 'multi' : 'single', text: base, options });
        } else {
          optionEls.forEach((e) => e.removeAttribute(ATTR_O));
        }
      }

      // Поля внутри условия: выпадающие списки (сопоставление, «выбор пропущенных слов») и поля ввода.
      // Каждое поле помечается в тексте условия как [поле N] прямо на своём месте — иначе при двух полях
      // в одном вопросе модель не понимает, какое из них какое (x_r / x_s в симплекс-методе).
      const validSelects = selects.filter((sel) => [...sel.options].filter((o) => o.textContent.trim() && !JUNK_OPTION.test(o.textContent.trim())).length >= 2);
      const fields = [...validSelects, ...(choices.length ? [] : texts)]
        .sort((x, y) => (x.compareDocumentPosition(y) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
      if (fields.length) {
        const marks = new Map(fields.map((f, i) => [f, fields.length > 1 ? `[поле ${i + 1}]` : '[поле]']));
        const skip = new Set(optionEls);
        container.querySelectorAll('.info, .im-controls, .submitbtns, .outcome, .validationerror').forEach((e) => skip.add(e));
        const fieldText = clip(nodeText(container, skip, marks), MAX_Q_TEXT * 2);
        if (fieldText.length >= 5) {
          for (const f of fields) {
            if (questions.length >= MAX_QUESTIONS) break;
            const mark = marks.get(f);
            // Подпись для окошка: текст прямо перед полем, например «x_r = [поле 1]»
            const at = fieldText.indexOf(mark);
            const before = at > 0 ? fieldText.slice(Math.max(0, at - 40), at).split('\n').pop().trim() : '';
            const label = `${before} ${mark}`.trim();
            const n = questions.length + 1;
            if (f.tagName === 'SELECT') {
              const opts = [...f.options].map((o) => o.textContent.trim()).filter((t) => t && !JUNK_OPTION.test(t));
              f.setAttribute(ATTR_O, `${n}:select`);
              questions.push({ n, kind: 'select', label, ctx: fieldText, ask: `Выберите значение для ${mark}.`, text: `${fieldText}\nВыберите значение для ${mark}.`, options: opts.map((t) => clip(t, MAX_OPT_TEXT)) });
            } else {
              f.setAttribute(ATTR_O, `${n}:text`);
              questions.push({ n, kind: 'text', label, ctx: fieldText, ask: `Введите значение для ${mark}.`, text: `${fieldText}\nВведите значение для ${mark}.`, options: [] });
            }
          }
        }
      }
    }

    return {
      title: document.title,
      url: location.href,
      questions,
      truncated: groups.size > MAX_QUESTIONS
    };
  }

  // ---------- Подсветка ----------

  function ensureStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.setAttribute(ATTR_UI, '');
    style.textContent = `
      [data-tpr-mark="sure"] { outline: 2px solid #1a9a4b !important; outline-offset: 2px !important; border-radius: 4px; background: rgba(26,154,75,.08) !important; }
      [data-tpr-mark="unsure"] { outline: 2px dashed #d39b00 !important; outline-offset: 2px !important; border-radius: 4px; background: rgba(211,155,0,.08) !important; }
      .tpr-badge { display: inline-block; margin-left: 6px; padding: 1px 6px; border-radius: 9px; font: 600 11px/16px system-ui, sans-serif;
        color: #fff; background: #1a9a4b; vertical-align: middle; white-space: nowrap; cursor: default; user-select: text; }
      .tpr-badge.unsure { background: #d39b00; }
      .tpr-badge.text { white-space: normal; max-width: 420px; }
    `;
    (document.head || document.documentElement).append(style);
  }

  function badge(text, sure, extraClass = '') {
    const b = document.createElement('span');
    b.className = `tpr-badge ${sure ? '' : 'unsure'} ${extraClass}`.trim();
    b.setAttribute(ATTR_UI, '');
    b.textContent = text;
    b.title = sure ? 'ТПР-Эксперт: ответ модели' : 'ТПР-Эксперт: модель не уверена — проверьте';
    return b;
  }

  // answers: [{ n, options?: [номера], value?: строка, sure: bool }]
  function highlight(answers) {
    clearMarks();
    ensureStyle();
    let marked = 0;
    let firstEl = null;
    for (const a of answers || []) {
      const sure = a.sure !== false;
      const mark = sure ? 'sure' : 'unsure';
      const select = document.querySelector(`[${ATTR_O}="${a.n}:select"]`);
      const text = document.querySelector(`[${ATTR_O}="${a.n}:text"]`);
      if (select && a.value) {
        select.setAttribute('data-tpr-mark', mark);
        select.after(badge(`→ ${a.value}`, sure, 'text'));
        firstEl ??= select;
        marked++;
        continue;
      }
      if (text && a.value) {
        text.setAttribute('data-tpr-mark', mark);
        text.after(badge(`ТПР: ${a.value}`, sure, 'text'));
        firstEl ??= text;
        marked++;
        continue;
      }
      let any = false;
      for (const o of a.options || []) {
        const el = document.querySelector(`[${ATTR_O}="${a.n}:${o}"]`);
        if (!el) continue;
        el.setAttribute('data-tpr-mark', mark);
        // Значок — в конец подписи, чтобы он стоял в одной строке с текстом варианта
        const label = el.querySelector('[data-region="answer-label"], label') || el;
        label.append(badge(sure ? '✓ ТПР' : '? ТПР', sure));
        firstEl ??= el;
        any = true;
      }
      if (any) marked++;
    }
    firstEl?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    return { marked };
  }

  function clearMarks() {
    document.querySelectorAll('.tpr-badge').forEach((b) => b.remove());
    document.querySelectorAll('[data-tpr-mark]').forEach((e) => e.removeAttribute('data-tpr-mark'));
  }

  function clear() {
    clearMarks();
    document.querySelectorAll(`[${ATTR_O}], [${ATTR_Q}]`).forEach((e) => {
      e.removeAttribute(ATTR_O);
      e.removeAttribute(ATTR_Q);
    });
    return { cleared: true };
  }

  globalThis.__tprPage = { scan, highlight, clear, clearMarks };
})();
