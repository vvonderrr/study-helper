// Popup — «тонкий» клиент.
// Источник правды — chrome.storage.local. Popup:
//   • рисует текущий диалог из storage и перерисовывает его по storage.onChanged;
//   • сам пишет только черновики (текст и картинки) — сразу при каждом изменении;
//   • все изменения диалогов отправляет в background командами.
// Благодаря этому закрытие popup ничего не ломает: открыли снова — прочитали storage.

import { KEYS, MSG, LIMITS, PROVIDERS, needsKey, chatKey, imgKey, draftTextKey, draftImgKey, uid } from './lib/constants.js';
import { store, getSettings } from './lib/store.js';
import { renderMarkdown } from './lib/markdown.js';
import { prepareImage } from './lib/image.js';

const $ = (id) => document.getElementById(id);
const els = {
  title: $('chatTitle'),
  model: $('modelLabel'),
  btnHistory: $('btnHistory'),
  btnNew: $('btnNew'),
  btnMode: $('btnMode'),
  btnPage: $('btnPage'),
  pageBar: $('pageBar'),
  btnSettings: $('btnSettings'),
  historyPanel: $('historyPanel'),
  historyList: $('historyList'),
  banner: $('banner'),
  messages: $('messages'),
  attachments: $('attachments'),
  btnAttach: $('btnAttach'),
  fileInput: $('fileInput'),
  input: $('input'),
  btnSend: $('btnSend'),
  toast: $('toast'),
  lightbox: $('lightbox'),
  lightboxImg: $('lightboxImg'),
  dropOverlay: $('dropOverlay')
};

const state = {
  chatId: null,
  chat: null,
  draftImages: [],          // [{ id, mime, base64 }]
  imgCache: new Map(),      // imgId → Promise<dataURL|null>
  rendered: new Map(),      // msgId → { sig, el } — чтобы не пересобирать весь DOM на каждый токен
  hasKey: false,
  historyOpen: false,
  sending: false,
  pendingDeleteId: null,
  tabId: null               // активная вкладка, для которой открыт popup
};

// ---------- Связь с background ----------

async function sendToBg(message) {
  let res;
  try {
    res = await chrome.runtime.sendMessage(message);
  } catch (err) {
    throw new Error(`Фоновый процесс недоступен: ${err.message}`);
  }
  if (!res?.ok) throw new Error(res?.error || 'Неизвестная ошибка');
  return res;
}

// ---------- Утилиты UI ----------

let toastTimer = null;
function toast(text, ms = 3500) {
  els.toast.textContent = text;
  els.toast.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => els.toast.classList.add('hidden'), ms);
}

function autosize() {
  els.input.style.height = 'auto';
  els.input.style.height = `${Math.min(els.input.scrollHeight, 90)}px`;
}

function openLightbox(src) {
  if (!src) return;
  els.lightboxImg.src = src;
  els.lightbox.classList.remove('hidden');
}

function formatDate(ts) {
  const d = new Date(ts);
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  return sameDay
    ? d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })
    : d.toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit', year: '2-digit' });
}

function loadImage(id) {
  if (!state.imgCache.has(id)) {
    state.imgCache.set(id, store.get(imgKey(id)).then((d) => (d ? `data:${d.mime};base64,${d.base64}` : null)));
  }
  return state.imgCache.get(id);
}

const lastMessage = () => state.chat?.messages[state.chat.messages.length - 1];
const isPending = () => lastMessage()?.status === 'pending';

// ---------- Настройки ----------

async function refreshSettings() {
  const s = await getSettings();
  state.hasKey = !needsKey(s.provider) || Boolean(s.apiKeys[s.provider]?.trim());
  els.model.textContent = `${PROVIDERS[s.provider] || s.provider} · ${s.models[s.provider]}`;
  const short = s.answerMode !== 'full';
  els.btnMode.textContent = short ? 'Кратко' : 'Подробно';
  els.btnMode.classList.toggle('short', short);
  if (state.hasKey) {
    els.banner.classList.add('hidden');
  } else {
    els.banner.innerHTML = '';
    els.banner.append('Не указан API-ключ.');
    const btn = document.createElement('button');
    btn.textContent = 'Открыть настройки';
    btn.addEventListener('click', () => chrome.runtime.openOptionsPage());
    els.banner.append(btn);
    els.banner.classList.remove('hidden');
  }
  updateComposerState();
}

// ---------- Диалог ----------

async function openChat(chatId) {
  state.chatId = chatId;
  state.rendered.clear();
  els.messages.innerHTML = '';

  const data = await store.getMany([chatKey(chatId), draftTextKey(chatId), draftImgKey(chatId)]);
  state.chat = data[chatKey(chatId)] || null;
  els.input.value = data[draftTextKey(chatId)] || '';
  state.draftImages = Array.isArray(data[draftImgKey(chatId)]) ? data[draftImgKey(chatId)] : [];

  autosize();
  renderAttachments();
  renderTitle();
  renderMessages(true);
  if (state.historyOpen) renderHistory();
  els.input.focus();
}

function renderTitle() {
  els.title.textContent = state.chat?.title || 'ТПР-Эксперт';
}

function renderEmpty() {
  const box = document.createElement('div');
  box.className = 'empty';
  const h = document.createElement('h2');
  h.textContent = 'Эксперт по теории принятия решений';
  const hint = document.createElement('div');
  hint.textContent = 'Пришлите задачу или тест текстом либо скриншотом (Ctrl+V).';
  box.append(h, hint);
  return box;
}

function buildMessageEl(m, isLast) {
  const wrap = document.createElement('div');
  wrap.className = `msg msg-${m.role}`;
  wrap.dataset.id = m.id;

  if (m.role === 'user') {
    if (m.notice) {
      const n = document.createElement('div');
      n.className = 'msg-notice';
      n.textContent = m.notice;
      wrap.append(n);
    }
    if (m.imageIds?.length) {
      const gallery = document.createElement('div');
      gallery.className = 'msg-images';
      for (const id of m.imageIds) {
        const img = document.createElement('img');
        img.alt = 'Изображение';
        loadImage(id).then((src) => { if (src) img.src = src; });
        img.addEventListener('click', () => openLightbox(img.src));
        gallery.append(img);
      }
      wrap.append(gallery);
    }
    if (m.text) {
      const t = document.createElement('div');
      t.className = 'msg-text';
      t.textContent = m.text; // текст пользователя — только textContent, без HTML
      wrap.append(t);
    }
    return wrap;
  }

  const body = document.createElement('div');
  body.className = 'msg-text md';
  if (m.text) body.innerHTML = renderMarkdown(m.text);
  if (m.status === 'pending') {
    if (m.text) {
      const cursor = document.createElement('span');
      cursor.className = 'cursor';
      // Курсор — в конец последнего текстового блока (у списка — в последний пункт)
      let target = body.lastElementChild || body;
      if ((target.tagName === 'UL' || target.tagName === 'OL') && target.lastElementChild) target = target.lastElementChild;
      if (target.classList?.contains('table-wrap') || target.tagName === 'PRE') target = body;
      target.append(cursor);
    } else {
      const label = m.phase === 'reading' ? 'Читаю скриншот, ищу в лекциях…' : 'Решаю…';
      body.innerHTML = `<div class="typing"><span></span><span></span><span></span>${label}</div>`;
    }
  }
  if (m.text || m.status === 'pending') wrap.append(body);

  // Данные, которые распознала модель, — чтобы сверить их со скриншотом
  if (m.details && m.status === 'done') {
    const det = document.createElement('details');
    det.className = 'msg-details';
    const sum = document.createElement('summary');
    sum.textContent = m.details.startsWith('Использованы материалы') ? 'Источники из базы знаний' : 'Распознанные данные и источники';
    const inner = document.createElement('div');
    inner.className = 'md';
    inner.innerHTML = renderMarkdown(m.details);
    det.append(sum, inner);
    wrap.append(det);
  }

  if (m.status === 'error') {
    const err = document.createElement('div');
    err.className = 'msg-error';
    err.textContent = m.error || 'Ошибка запроса';
    wrap.append(err);
  } else if (m.status === 'stopped') {
    const note = document.createElement('div');
    note.className = 'msg-note';
    note.textContent = 'Генерация остановлена';
    wrap.append(note);
  }

  if (m.status !== 'pending') {
    const actions = document.createElement('div');
    actions.className = 'msg-actions';
    if (m.text) {
      const copy = document.createElement('button');
      copy.textContent = 'Копировать';
      copy.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(m.text);
          toast('Скопировано', 1500);
        } catch {
          toast('Не удалось скопировать');
        }
      });
      actions.append(copy);
    }
    if (isLast && (m.status === 'error' || m.status === 'stopped')) {
      const retry = document.createElement('button');
      retry.textContent = 'Повторить';
      retry.addEventListener('click', () => {
        sendToBg({ type: MSG.RETRY, chatId: state.chatId, msgId: m.id }).catch((e) => toast(e.message));
      });
      actions.append(retry);
    }
    if (actions.childElementCount) wrap.append(actions);
  }
  return wrap;
}

// Ключевой рендер: пересобирает только изменившиеся сообщения.
// Во время стриминга меняется одно последнее — картинки выше не мигают.
function renderMessages(forceBottom = false) {
  const box = els.messages;
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  const msgs = state.chat?.messages ?? [];

  if (!msgs.length) {
    state.rendered.clear();
    box.innerHTML = '';
    box.append(renderEmpty());
    updateComposerState();
    return;
  }
  box.querySelector('.empty')?.remove();

  const seen = new Set();
  let prevEl = null;
  msgs.forEach((m, i) => {
    const isLast = i === msgs.length - 1;
    seen.add(m.id);
    const sig = `${m.status}|${m.phase || ''}|${m.error}|${isLast}|${m.text}|${m.details || ''}`;
    let entry = state.rendered.get(m.id);
    if (!entry || entry.sig !== sig) {
      const el = buildMessageEl(m, isLast);
      if (entry) entry.el.replaceWith(el);
      entry = { sig, el };
      state.rendered.set(m.id, entry);
    }
    const expected = prevEl ? prevEl.nextSibling : box.firstChild;
    if (entry.el !== expected) box.insertBefore(entry.el, expected);
    prevEl = entry.el;
  });
  for (const [id, entry] of state.rendered) {
    if (!seen.has(id)) {
      entry.el.remove();
      state.rendered.delete(id);
    }
  }

  if (forceBottom || nearBottom) box.scrollTop = box.scrollHeight;
  updateComposerState();
}

function updateComposerState() {
  const pending = isPending();
  els.btnSend.classList.toggle('stop', pending);
  els.btnSend.textContent = pending ? '■' : '➤';
  els.btnSend.title = pending ? 'Остановить генерацию' : 'Отправить';
  const empty = !els.input.value.trim() && state.draftImages.length === 0;
  els.btnSend.disabled = state.sending || (!pending && (empty || !state.hasKey));
  els.btnAttach.disabled = state.draftImages.length >= LIMITS.MAX_IMAGES;
}

// ---------- Черновик ----------
// Пишется сразу на каждое изменение (без debounce): popup может закрыться
// в любую миллисекунду, и отложенная запись просто не выполнится.

function saveDraftText() {
  if (!state.chatId) return;
  const key = draftTextKey(state.chatId);
  const value = els.input.value;
  (value ? store.set({ [key]: value }) : store.remove(key)).catch((e) => console.error(e));
  updateComposerState();
}

function saveDraftImages() {
  if (!state.chatId) return Promise.resolve();
  const key = draftImgKey(state.chatId);
  return (state.draftImages.length ? store.set({ [key]: state.draftImages }) : store.remove(key))
    .catch((e) => toast(`Не удалось сохранить черновик: ${e.message}`));
}

function renderAttachments() {
  els.attachments.innerHTML = '';
  for (const img of state.draftImages) {
    const item = document.createElement('div');
    item.className = 'att';
    const el = document.createElement('img');
    el.src = `data:${img.mime};base64,${img.base64}`;
    el.alt = 'Вложение';
    el.addEventListener('click', () => openLightbox(el.src));
    const del = document.createElement('button');
    del.textContent = '✕';
    del.title = 'Убрать';
    del.addEventListener('click', () => {
      state.draftImages = state.draftImages.filter((x) => x.id !== img.id);
      renderAttachments();
      saveDraftImages();
    });
    item.append(el, del);
    els.attachments.append(item);
  }
  updateComposerState();
}

async function addFiles(fileList) {
  const files = [...fileList].filter((f) => f.type.startsWith('image/'));
  if (!files.length) return;
  const free = LIMITS.MAX_IMAGES - state.draftImages.length;
  if (free <= 0) {
    toast(`Не больше ${LIMITS.MAX_IMAGES} изображений в сообщении`);
    return;
  }
  if (files.length > free) toast(`Добавлено только ${free} из ${files.length}: лимит ${LIMITS.MAX_IMAGES}`);

  for (const file of files.slice(0, free)) {
    try {
      const { mime, base64 } = await prepareImage(file);
      state.draftImages.push({ id: uid(), mime, base64 });
    } catch (err) {
      toast(`${file.name || 'Изображение'}: ${err.message}`);
    }
  }
  renderAttachments();
  await saveDraftImages();
}

// ---------- Отправка ----------

async function onSendClick() {
  if (isPending()) {
    const last = lastMessage();
    sendToBg({ type: MSG.STOP, chatId: state.chatId, msgId: last.id }).catch((e) => toast(e.message));
    return;
  }
  const text = els.input.value.trim();
  const images = state.draftImages.map(({ mime, base64 }) => ({ mime, base64 }));
  if (state.sending || (!text && !images.length)) return;
  if (!state.hasKey) {
    toast('Сначала укажите API-ключ в настройках');
    return;
  }

  state.sending = true;
  updateComposerState();
  try {
    const res = await sendToBg({ type: MSG.SEND, chatId: state.chatId, text, images });
    if (res?.newChat) toast('Чат переполнился — продолжаю в новом');
    // Background уже удалил черновик из storage — синхронизируем UI
    els.input.value = '';
    state.draftImages = [];
    autosize();
    renderAttachments();
  } catch (err) {
    toast(err.message, 5000); // черновик не трогаем — пользователь ничего не теряет
  } finally {
    state.sending = false;
    updateComposerState();
  }
}

// ---------- История диалогов ----------

async function renderHistory() {
  const index = await store.get(KEYS.INDEX, []);
  els.historyList.innerHTML = '';
  if (!index.length) {
    const li = document.createElement('li');
    li.className = 'history-item';
    li.textContent = 'Пока пусто';
    els.historyList.append(li);
    return;
  }
  for (const entry of index) {
    const li = document.createElement('li');
    li.className = `history-item${entry.id === state.chatId ? ' active' : ''}`;

    const textBox = document.createElement('div');
    textBox.className = 'h-text';
    const title = document.createElement('div');
    title.className = 'h-title';
    title.textContent = entry.title;
    const date = document.createElement('div');
    date.className = 'h-date';
    date.textContent = formatDate(entry.updatedAt);
    textBox.append(title, date);

    // Удаление в два клика вместо confirm(): модальные диалоги в popup ведут себя ненадёжно
    const del = document.createElement('button');
    del.className = `h-del${state.pendingDeleteId === entry.id ? ' confirm' : ''}`;
    del.textContent = state.pendingDeleteId === entry.id ? 'Удалить?' : '✕';
    del.title = 'Удалить диалог';
    del.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (state.pendingDeleteId !== entry.id) {
        state.pendingDeleteId = entry.id;
        renderHistory();
        return;
      }
      state.pendingDeleteId = null;
      try {
        await sendToBg({ type: MSG.DELETE_CHAT, chatId: entry.id });
      } catch (err) {
        toast(err.message);
      }
    });

    li.append(textBox, del);
    li.addEventListener('click', async () => {
      state.pendingDeleteId = null;
      toggleHistory(false);
      if (entry.id === state.chatId) return;
      try {
        await sendToBg({ type: MSG.SWITCH_CHAT, chatId: entry.id });
      } catch (err) {
        toast(err.message);
      }
    });
    els.historyList.append(li);
  }
}

function toggleHistory(force) {
  state.historyOpen = typeof force === 'boolean' ? force : !state.historyOpen;
  state.pendingDeleteId = null;
  els.historyPanel.classList.toggle('hidden', !state.historyOpen);
  if (state.historyOpen) renderHistory();
}

// ---------- Синхронизация со storage ----------

function onStorageChanged(changes, area) {
  if (area !== 'local') return;

  // Текущий диалог сменился (переключение, удаление, другое окно)
  if (changes[KEYS.CURRENT]?.newValue && changes[KEYS.CURRENT].newValue !== state.chatId) {
    openChat(changes[KEYS.CURRENT].newValue);
    return;
  }

  const ck = state.chatId && chatKey(state.chatId);
  if (ck && changes[ck] && changes[ck].newValue) {
    state.chat = changes[ck].newValue;
    renderTitle();
    renderMessages();
  }

  // Черновик изменился извне (background очистил после отправки или правка в другом окне)
  const dk = state.chatId && draftTextKey(state.chatId);
  if (dk && changes[dk] && document.activeElement !== els.input) {
    els.input.value = changes[dk].newValue || '';
    autosize();
    updateComposerState();
  }
  const dik = state.chatId && draftImgKey(state.chatId);
  if (dik && changes[dik]) {
    const next = changes[dik].newValue || [];
    const same = next.length === state.draftImages.length && next.every((x, i) => x.id === state.draftImages[i]?.id);
    if (!same) {
      state.draftImages = next;
      renderAttachments();
    }
  }

  if (changes[KEYS.INDEX] && state.historyOpen) renderHistory();
  if (changes[KEYS.SETTINGS]) refreshSettings();
  if (changes[KEYS.PAGE]) renderPageBar(changes[KEYS.PAGE].newValue);
}

// ---------- События ----------

function bindEvents() {
  els.input.addEventListener('input', () => {
    autosize();
    saveDraftText();
  });
  els.input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      if (!isPending()) onSendClick();
    }
  });
  els.btnSend.addEventListener('click', onSendClick);

  els.btnAttach.addEventListener('click', () => els.fileInput.click());
  els.fileInput.addEventListener('change', async () => {
    await addFiles(els.fileInput.files);
    els.fileInput.value = '';
  });

  // Ctrl+V со скриншотом — самый быстрый способ прикрепить условие задачи
  document.addEventListener('paste', (e) => {
    const files = [...(e.clipboardData?.items || [])]
      .filter((it) => it.kind === 'file' && it.type.startsWith('image/'))
      .map((it) => it.getAsFile())
      .filter(Boolean);
    if (files.length) {
      e.preventDefault();
      addFiles(files);
    }
  });

  let dragDepth = 0;
  document.addEventListener('dragenter', (e) => {
    if (![...(e.dataTransfer?.types || [])].includes('Files')) return;
    dragDepth++;
    els.dropOverlay.classList.remove('hidden');
  });
  document.addEventListener('dragleave', () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) els.dropOverlay.classList.add('hidden');
  });
  document.addEventListener('dragover', (e) => e.preventDefault());
  document.addEventListener('drop', (e) => {
    e.preventDefault();
    dragDepth = 0;
    els.dropOverlay.classList.add('hidden');
    if (e.dataTransfer?.files?.length) addFiles(e.dataTransfer.files);
  });

  els.btnNew.addEventListener('click', async () => {
    toggleHistory(false);
    try {
      await sendToBg({ type: MSG.NEW_CHAT });
    } catch (err) {
      toast(err.message);
    }
  });
  els.btnHistory.addEventListener('click', () => toggleHistory());
  // Режим влияет только на следующие запросы; refreshSettings вызовется через onChanged
  els.btnMode.addEventListener('click', async () => {
    try {
      const current = await getSettings(); // уже с миграцией старых значений
      const next = current.answerMode === 'full' ? 'short' : 'full';
      await store.set({ [KEYS.SETTINGS]: { ...current, answerMode: next } });
      toast(next === 'short' ? 'Режим «Кратко»: только итоговый ответ' : 'Режим «Подробно»: решение с разбором', 2000);
    } catch (err) {
      toast(`Не удалось переключить режим: ${err.message}`);
    }
  });
  els.btnSettings.addEventListener('click', () => chrome.runtime.openOptionsPage());
  els.btnPage.addEventListener('click', solvePage);

  els.lightbox.addEventListener('click', () => els.lightbox.classList.add('hidden'));
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (!els.lightbox.classList.contains('hidden')) {
      els.lightbox.classList.add('hidden');
      e.preventDefault();
    } else if (state.historyOpen) {
      toggleHistory(false);
      e.preventDefault();
    }
  });
}


// ---------- Ответы на странице ----------
// Сама работа идёт в background (popup можно закрыть), здесь только кнопки и статус из storage.

function pbButton(text, onClick) {
  const b = document.createElement('button');
  b.type = 'button';
  b.textContent = text;
  b.addEventListener('click', onClick);
  return b;
}

function renderPageBar(p) {
  const bar = els.pageBar;
  if (!p || p.tabId !== state.tabId) {
    bar.classList.add('hidden');
    bar.replaceChildren();
    return;
  }
  bar.className = 'page-bar';
  const row = document.createElement('div');
  row.className = 'pb-row';
  const text = document.createElement('div');
  text.className = 'pb-text';
  row.append(text);
  const children = [row];

  if (p.state === 'scanning' || p.state === 'solving') {
    bar.classList.add('busy');
    text.textContent = p.state === 'scanning'
      ? '🎯 Ищу вопросы на странице…'
      : `🎯 Решаю ${p.total} ${plural(p.total, 'вопрос', 'вопроса', 'вопросов')}… Окно можно закрыть.`;
    row.append(pbButton('Стоп', clearPage));
  } else if (p.state === 'error') {
    bar.classList.add('error');
    text.textContent = p.error || 'Ошибка';
    row.append(pbButton('Ещё раз', solvePage));
  } else if (p.state === 'done') {
    const cut = p.found > p.total ? ` (решено первых ${p.total} из ${p.found}: не влезло в контекст)` : '';
    text.textContent = `Готово: ${p.marked} из ${p.total}${cut}. Ответы — в списке ниже.`;
    row.append(pbButton('↻', solvePage));
    if (p.items?.length) {
      const det = document.createElement('details');
      const sum = document.createElement('summary');
      sum.textContent = 'Ответы списком';
      const ol = document.createElement('ol');
      for (const it of p.items) {
        const li = document.createElement('li');
        if (it.sure === false) li.className = 'unsure';
        if (it.sure === null) li.className = 'none';
        const q = document.createElement('span');
        q.className = 'pb-q';
        q.textContent = `${it.q} → `;
        const a = document.createElement('b');
        a.className = 'pb-a';
        a.textContent = it.a;
        li.append(q, a);
        ol.append(li);
      }
      det.append(sum, ol);
      children.push(det);
    }
  }
  bar.replaceChildren(...children);
}

function plural(n, one, few, many) {
  const m10 = n % 10;
  const m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return one;
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return few;
  return many;
}

async function solvePage() {
  if (!state.hasKey) {
    toast('Сначала укажите API-ключ в настройках');
    return;
  }
  if (state.tabId == null) {
    toast('Не удалось определить вкладку');
    return;
  }
  // Ответ появится в окошке на самой странице — popup закрываем, чтобы его было видно
  try {
    await sendToBg({ type: MSG.PAGE_SOLVE, tabId: state.tabId });
    window.close();
  } catch (e) {
    toast(e.message, 5000);
  }
}

async function clearPage() {
  if (state.tabId == null) return;
  try {
    await sendToBg({ type: MSG.PAGE_CLEAR, tabId: state.tabId });
  } catch (err) {
    toast(err.message);
  }
}

async function initPage() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    state.tabId = tab?.id ?? null;
  } catch {
    state.tabId = null;
  }
  renderPageBar(await store.get(KEYS.PAGE));
}

// ---------- Старт ----------

async function init() {
  bindEvents();
  chrome.storage.onChanged.addListener(onStorageChanged);
  await refreshSettings();
  await initPage();
  const { chatId } = await sendToBg({ type: MSG.ENSURE_CHAT });
  await openChat(chatId);
}

init().catch((err) => {
  console.error(err);
  toast(`Ошибка запуска: ${err.message}`, 8000);
});
