// Автоответ на страницах теста СДО: при открытии страницы считывает вопросы и показывает
// маленькое окошко с ответами. Варианты в самом тесте НЕ подсвечиваются, ничего не выбирается
// и не нажимается — ответ только в окошке. Работает вместе с content/page.js (он находит вопросы).

(() => {
  if (globalThis.__tprAutoStarted) return;
  globalThis.__tprAutoStarted = true;

  const POS_KEY = 'tprPanelPos';     // где стоит окошко (общая настройка для всех страниц)
  const MIN_KEY = 'tprPanelMin';     // свёрнуто ли окошко
  const SCAN_DELAY_MS = 400;         // MathJax и Moodle дорисовывают вопрос после загрузки
  const RESCAN_TIMEOUT_MS = 4000;    // сколько ждём появления вопросов на медленной странице

  // Страница теста Moodle: форма попытки с блоками вопросов
  const isQuizPage = () => !!document.querySelector('#responseform .que, form[action*="processattempt"] .que, .que .formulation');

  function waitForQuestions() {
    return new Promise((resolve) => {
      if (isQuizPage()) return resolve(true);
      const obs = new MutationObserver(() => {
        if (isQuizPage()) {
          obs.disconnect();
          resolve(true);
        }
      });
      obs.observe(document.documentElement, { childList: true, subtree: true });
      setTimeout(() => {
        obs.disconnect();
        resolve(isQuizPage());
      }, RESCAN_TIMEOUT_MS);
    });
  }

  // ---------- Окошко ----------

  const CSS = `
    :host { all: initial; }
    .panel { position: fixed; z-index: 2147483647; width: 300px; max-height: 60vh; display: flex; flex-direction: column;
      font: 13px/1.4 system-ui, -apple-system, "Segoe UI", sans-serif; color: #1f2328; background: #fff;
      border: 1px solid #d0d7de; border-radius: 10px; box-shadow: 0 6px 24px rgba(0,0,0,.18); overflow: hidden; }
    .panel.min { width: auto; }
    .head { display: flex; align-items: center; gap: 6px; padding: 6px 8px; background: #f6f8fa; border-bottom: 1px solid #d0d7de;
      cursor: move; user-select: none; }
    .panel.min .head { border-bottom: none; }
    .title { flex: 1; font-weight: 600; white-space: nowrap; }
    .btn { border: none; background: transparent; cursor: pointer; font-size: 14px; line-height: 1; padding: 3px 5px;
      border-radius: 5px; color: #57606a; }
    .btn:hover { background: #e6e9ec; color: #1f2328; }
    .body { padding: 8px 10px; overflow-y: auto; }
    .panel.min .body, .panel.min .foot { display: none; }
    .status { color: #57606a; }
    .error { color: #c0392b; }
    ol { margin: 0; padding-left: 20px; }
    li { margin: 0 0 6px; }
    .q { color: #57606a; font-size: 12px; display: block; }
    .a { font-weight: 600; color: #1a7f45; }
    li.unsure .a { color: #9a6b00; }
    li.unsure .a::after { content: "  (не уверена)"; font-weight: 400; font-size: 11px; }
    li.none .a { color: #8c959f; font-weight: 400; }
    .foot { display: flex; gap: 6px; padding: 6px 10px; border-top: 1px solid #eaeef2; font-size: 12px; color: #8c959f; }
    .foot .grow { flex: 1; }
    .foot:has(.grow:empty) { display: none; } /* пустая нижняя строка не нужна */
    .link { border: none; background: none; color: #0969da; cursor: pointer; padding: 0; font: inherit; }
    .link:hover { text-decoration: underline; }
    .dots::after { content: "…"; animation: d 1.2s steps(3, end) infinite; display: inline-block; width: 1em; overflow: hidden; vertical-align: bottom; }
    @keyframes d { from { width: 0 } to { width: 1em } }
  `;

  let host = null;
  let ui = null;
  let lastQuestions = null;

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function loadLocal(key, fallback) {
    try {
      const v = localStorage.getItem(key);
      return v == null ? fallback : JSON.parse(v);
    } catch {
      return fallback; // localStorage может быть недоступен — не критично
    }
  }
  function saveLocal(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      // позиция окошка просто не запомнится
    }
  }

  function clampPos(pos) {
    const w = window.innerWidth;
    const h = window.innerHeight;
    return {
      x: Math.min(Math.max(0, pos.x), Math.max(0, w - 120)),
      y: Math.min(Math.max(0, pos.y), Math.max(0, h - 40))
    };
  }

  function createPanel() {
    host = document.createElement('div');
    host.setAttribute('data-tpr-ui', '');
    const root = host.attachShadow({ mode: 'closed' });
    const style = el('style');
    style.textContent = CSS;
    const panel = el('div', 'panel');
    const head = el('div', 'head');
    const title = el('span', 'title', '');
    const bRetry = el('button', 'btn', '↻');
    bRetry.title = 'Решить заново (без кэша)';
    const bMin = el('button', 'btn', '–');
    bMin.title = 'Свернуть';
    const bClose = el('button', 'btn', '✕');
    bClose.title = 'Закрыть на этой странице';
    head.append(title, bRetry, bMin, bClose);
    const body = el('div', 'body');
    const foot = el('div', 'foot');
    const info = el('span', 'grow');
    foot.append(info);
    panel.append(head, body, foot);
    root.append(style, panel);
    document.documentElement.append(host);

    // Позиция: по умолчанию правый нижний угол
    const def = { x: window.innerWidth - 316, y: window.innerHeight - 260 };
    const pos = clampPos(loadLocal(POS_KEY, def));
    panel.style.left = `${pos.x}px`;
    panel.style.top = `${pos.y}px`;
    if (loadLocal(MIN_KEY, false)) panel.classList.add('min');

    // Перетаскивание за заголовок
    head.addEventListener('pointerdown', (e) => {
      if (e.target.closest('button')) return;
      const startX = e.clientX - panel.offsetLeft;
      const startY = e.clientY - panel.offsetTop;
      head.setPointerCapture(e.pointerId);
      const move = (ev) => {
        const p = clampPos({ x: ev.clientX - startX, y: ev.clientY - startY });
        panel.style.left = `${p.x}px`;
        panel.style.top = `${p.y}px`;
      };
      const up = () => {
        head.removeEventListener('pointermove', move);
        head.removeEventListener('pointerup', up);
        saveLocal(POS_KEY, { x: panel.offsetLeft, y: panel.offsetTop });
      };
      head.addEventListener('pointermove', move);
      head.addEventListener('pointerup', up);
    });

    bMin.addEventListener('click', () => {
      panel.classList.toggle('min');
      bMin.textContent = panel.classList.contains('min') ? '+' : '–';
      saveLocal(MIN_KEY, panel.classList.contains('min'));
    });
    bMin.textContent = panel.classList.contains('min') ? '+' : '–';
    bClose.addEventListener('click', () => {
      host.remove();
      host = null;
    });
    bRetry.addEventListener('click', () => run(true));
    ui = { panel, body, info };
  }

  function setStatus(text, isError = false, busy = false) {
    if (!host) return;
    ui.body.replaceChildren(el('div', `${isError ? 'error' : 'status'}${busy ? ' dots' : ''}`, text));
    ui.info.textContent = '';
  }

  function renderAnswers(res) {
    if (!host) return;
    const ol = el('ol');
    for (const it of res.items || []) {
      const li = el('li', it.sure === false ? 'unsure' : it.sure === null ? 'none' : '');
      if ((res.items || []).length > 1) li.append(el('span', 'q', it.q));
      li.append(el('span', 'a', it.a));
      ol.append(li);
    }
    ui.body.replaceChildren(ol);
    const parts = [];
    if (res.cached) parts.push('из кэша');
    if (res.found > res.total) parts.push(`решено ${res.total} из ${res.found}`);
    ui.info.textContent = parts.join(' · ');
  }

  // ---------- Запуск ----------

  let runId = 0;

  // manual — запуск кнопкой 🎯 из расширения: работает даже при выключенном автоответе
  async function run(force = false, manual = false) {
    const id = ++runId;
    if (!host) createPanel();
    setStatus('Читаю вопрос', false, true);

    const page = globalThis.__tprPage?.scan();
    const questions = page?.questions || [];
    if (!questions.length) {
      setStatus('Не нашла вопрос с вариантами. Если вопрос картинкой — отправь скриншот в чат расширения.', true);
      return;
    }
    lastQuestions = questions;
    globalThis.__tprPage?.clear(); // служебные data-атрибуты scan() сразу убираем — страница как была
    setStatus('Решаю', false, true);

    let res;
    try {
      res = await chrome.runtime.sendMessage({ type: 'PAGE_AUTO', questions, force, manual });
    } catch (err) {
      // Расширение обновили/перезагрузили — у старой страницы связь пропала
      if (id === runId) setStatus('Связь с расширением потеряна. Обновите страницу (F5).', true);
      return;
    }
    if (id !== runId) return; // пока ждали, нажали ↻ — этот ответ уже не нужен
    if (!res?.ok) return setStatus(res?.error || 'Ошибка', true);
    if (res.disabled) {
      host?.remove();
      host = null;
      return;
    }
    if (res.stopped) return;
    if (res.error) return setStatus(res.error, true);
    renderAnswers(res);
  }

  async function start() {
    try {
      const { settings } = await chrome.storage.local.get('settings');
      if (settings?.autoPage === false) return;
    } catch {
      return; // контекст расширения недоступен
    }
    if (!(await waitForQuestions())) return;
    await new Promise((r) => setTimeout(r, SCAN_DELAY_MS));
    if (!globalThis.__tprPage) return;
    run(false);
  }

  // Для кнопки 🎯: фон вызывает __tprRun(true) после вставки скрипта во вкладку
  globalThis.__tprRun = (manual = true) => run(false, manual);

  start();
})();
