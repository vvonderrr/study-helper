// Background service worker.
// Через него проходят ВСЕ изменения диалогов: popup только читает storage и пишет черновики.
// Поэтому запрос к API живёт независимо от popup: закрыли окно — генерация продолжается,
// текст пишется в storage, при повторном открытии popup просто рисует то, что там лежит.

import { KEYS, MSG, LIMITS, ALLOWED_MIME, chatKey, imgKey, draftTextKey, draftImgKey, uid, effectiveContext } from './lib/constants.js';
import { store, getSettings } from './lib/store.js';
import { streamCompletion, ApiError } from './lib/providers.js';
import { finalizeShortAnswer } from './lib/answer.js';
import { PAGE_PROMPT, formatQuestions, fitQuestions, parsePageAnswer, summarize } from './lib/page-solve.js';
import { TRANSCRIBE_PROMPT } from './lib/prompt.js';
import { KB_KEYS, KB_LIMITS, kbDocKey, buildIndex, search, formatContext, formatSources } from './lib/kb.js';

// ---------- Мьютекс ----------
// chrome.storage не умеет транзакции, а изменения идут по схеме «прочитал → изменил → записал».
// Без очереди два параллельных обновления (стриминг + новое сообщение) затирали бы друг друга.
let lockQueue = Promise.resolve();
function withLock(fn) {
  const run = lockQueue.then(fn);
  lockQueue = run.catch(() => {});
  return run;
}

// ---------- Активные запросы и keep-alive ----------
// msgId → { controller, chatId }. Живёт только в памяти SW: если SW убит,
// карта пуста, а незавершённые задачи восстанавливаются из KEYS.JOBS.
const inflight = new Map();
let keepAliveTimer = null;

// SW выгружается после 30 с простоя. Долгий fetch сам по себе таймер не сбрасывает,
// а любой вызов extension API — сбрасывает. Пингуем, пока есть активные запросы.
function updateKeepAlive() {
  if (inflight.size > 0 && !keepAliveTimer) {
    keepAliveTimer = setInterval(() => {
      chrome.runtime.getPlatformInfo().catch(() => {});
    }, LIMITS.KEEPALIVE_MS);
  } else if (inflight.size === 0 && keepAliveTimer) {
    clearInterval(keepAliveTimer);
    keepAliveTimer = null;
  }
}

// ---------- Операции с диалогами (вызываются ТОЛЬКО под withLock) ----------

function makeTitle(text, imageCount) {
  const clean = (text || '').replace(/\s+/g, ' ').trim();
  if (clean) return clean.length > 48 ? `${clean.slice(0, 48)}…` : clean;
  return imageCount ? 'Задача с изображения' : 'Новый диалог';
}

function upsertIndex(index, chat) {
  const entry = { id: chat.id, title: chat.title, updatedAt: chat.updatedAt };
  const rest = index.filter((e) => e.id !== chat.id);
  return [entry, ...rest];
}

async function createChatUnlocked() {
  const now = Date.now();
  const chat = { id: uid(), title: 'Новый диалог', createdAt: now, updatedAt: now, messages: [] };
  const index = await store.get(KEYS.INDEX, []);
  await store.set({
    [chatKey(chat.id)]: chat,
    [KEYS.INDEX]: upsertIndex(index, chat),
    [KEYS.CURRENT]: chat.id
  });
  return chat.id;
}

async function updateMessage(chatId, msgId, patch, touchIndex = false) {
  return withLock(async () => {
    const chat = await store.get(chatKey(chatId));
    const msg = chat?.messages.find((m) => m.id === msgId);
    if (!msg) return; // диалог удалили во время генерации — молча выходим
    Object.assign(msg, patch);
    chat.updatedAt = Date.now();
    const items = { [chatKey(chatId)]: chat };
    if (touchIndex) items[KEYS.INDEX] = upsertIndex(await store.get(KEYS.INDEX, []), chat);
    await store.set(items);
  });
}

async function removeJobUnlocked(msgId) {
  const jobs = await store.get(KEYS.JOBS, []);
  const next = jobs.filter((j) => j.msgId !== msgId);
  if (next.length !== jobs.length) await store.set({ [KEYS.JOBS]: next });
}

// ---------- Обработчики команд из popup ----------

async function ensureCurrentChat() {
  return withLock(async () => {
    const currentId = await store.get(KEYS.CURRENT);
    if (currentId && (await store.get(chatKey(currentId)))) return { chatId: currentId };

    // Текущий потерян (например, удалён в другом окне) — берём самый свежий из существующих
    const index = await store.get(KEYS.INDEX, []);
    for (const entry of index) {
      if (await store.get(chatKey(entry.id))) {
        await store.set({ [KEYS.CURRENT]: entry.id });
        return { chatId: entry.id };
      }
    }
    return { chatId: await createChatUnlocked() };
  });
}

async function newChat() {
  return withLock(async () => {
    // Не плодим пустые диалоги: если текущий ещё пустой — он и есть «новый»
    const currentId = await store.get(KEYS.CURRENT);
    const current = currentId ? await store.get(chatKey(currentId)) : null;
    if (current && current.messages.length === 0) return { chatId: current.id };
    return { chatId: await createChatUnlocked() };
  });
}

async function switchChat({ chatId }) {
  return withLock(async () => {
    if (!(await store.get(chatKey(chatId)))) throw new Error('Диалог не найден');
    await store.set({ [KEYS.CURRENT]: chatId });
    return { chatId };
  });
}

async function deleteChat({ chatId }) {
  // Прерываем генерацию в удаляемом диалоге
  for (const [, job] of inflight) {
    if (job.chatId === chatId) job.controller.abort();
  }
  return withLock(async () => {
    const chat = await store.get(chatKey(chatId));
    const imageKeys = (chat?.messages || []).flatMap((m) => (m.imageIds || []).map(imgKey));
    await store.remove([chatKey(chatId), draftTextKey(chatId), draftImgKey(chatId), ...imageKeys]);

    const index = (await store.get(KEYS.INDEX, [])).filter((e) => e.id !== chatId);
    const jobs = (await store.get(KEYS.JOBS, [])).filter((j) => j.chatId !== chatId);
    const items = { [KEYS.INDEX]: index, [KEYS.JOBS]: jobs };

    const currentId = await store.get(KEYS.CURRENT);
    await store.set(items);
    if (currentId === chatId) {
      if (index.length) await store.set({ [KEYS.CURRENT]: index[0].id });
      else await createChatUnlocked();
    }
    return { chatId: await store.get(KEYS.CURRENT) };
  });
}

async function clearAll() {
  for (const [, job] of inflight) job.controller.abort();
  return withLock(async () => {
    const all = await chrome.storage.local.get(null);
    const keys = Object.keys(all).filter((k) => k !== KEYS.SETTINGS);
    await store.remove(keys);
    return { chatId: await createChatUnlocked() };
  });
}

function validateImage(img) {
  if (!img || typeof img.base64 !== 'string' || !img.base64) throw new Error('Повреждённое изображение');
  if (!ALLOWED_MIME.includes(img.mime)) throw new Error(`Формат ${img.mime} не поддерживается`);
  const bytes = Math.floor(img.base64.length * 0.75);
  if (bytes > LIMITS.MAX_IMAGE_BYTES) throw new Error('Изображение слишком большое');
}

async function handleSend({ chatId, text, images }) {
  const cleanText = typeof text === 'string' ? text.trim() : '';
  const imgs = Array.isArray(images) ? images : [];
  if (!cleanText && imgs.length === 0) throw new Error('Пустое сообщение');
  if (cleanText.length > LIMITS.MAX_TEXT) throw new Error(`Текст длиннее ${LIMITS.MAX_TEXT} символов`);
  if (imgs.length > LIMITS.MAX_IMAGES) throw new Error(`Не больше ${LIMITS.MAX_IMAGES} изображений за раз`);
  imgs.forEach(validateImage);
  const settings = await getSettings();

  const { msgId, targetId } = await withLock(async () => {
    let chat = await store.get(chatKey(chatId));
    if (!chat) throw new Error('Диалог не найден');
    if (chat.messages.some((m) => m.status === 'pending')) {
      throw new Error('Дождитесь окончания текущего ответа');
    }

    // Чат не влезает в контекст модели — продолжаем в новом (popup переключится сам по KEYS.CURRENT)
    let targetId = chatId;
    let notice = null;
    if (chatOverflows(chat, cleanText, imgs.length, settings)) {
      targetId = await createChatUnlocked();
      chat = await store.get(chatKey(targetId));
      chat.continuedFrom = chatId;
      notice = 'Прошлый чат не помещается в память модели — продолжаю в новом.';
    }

    const now = Date.now();
    const items = {};
    const imageIds = imgs.map((img) => {
      const id = uid();
      items[imgKey(id)] = { mime: img.mime, base64: img.base64 };
      return id;
    });

    if (chat.messages.length === 0) chat.title = makeTitle(cleanText, imgs.length);
    const userMsg = { id: uid(), role: 'user', text: cleanText, imageIds, createdAt: now };
    if (notice) userMsg.notice = notice;
    const assistantMsg = { id: uid(), role: 'assistant', text: '', status: 'pending', error: null, createdAt: now };
    chat.messages.push(userMsg, assistantMsg);
    chat.updatedAt = now;

    const jobs = await store.get(KEYS.JOBS, []);
    jobs.push({ chatId: targetId, msgId: assistantMsg.id, attempts: 0 });

    items[chatKey(targetId)] = chat;
    items[KEYS.INDEX] = upsertIndex(await store.get(KEYS.INDEX, []), chat);
    items[KEYS.JOBS] = jobs;
    // Одна запись = атомарно: сообщение, картинки и задача появляются вместе
    await store.set(items);
    // Черновик отправлен — чистим его здесь, а не в popup: popup мог уже закрыться
    await store.remove([draftTextKey(chatId), draftImgKey(chatId)]);
    return { msgId: assistantMsg.id, targetId };
  });

  void runJob(targetId, msgId);
  return { msgId, chatId: targetId, newChat: targetId !== chatId };
}

async function handleRetry({ chatId, msgId }) {
  await withLock(async () => {
    const chat = await store.get(chatKey(chatId));
    if (!chat) throw new Error('Диалог не найден');
    const last = chat.messages[chat.messages.length - 1];
    if (!last || last.id !== msgId || last.role !== 'assistant') {
      throw new Error('Повторить можно только последний ответ');
    }
    if (last.status === 'pending') return;
    Object.assign(last, { text: '', status: 'pending', error: null });
    chat.updatedAt = Date.now();
    const jobs = (await store.get(KEYS.JOBS, [])).filter((j) => j.msgId !== msgId);
    jobs.push({ chatId, msgId, attempts: 0 });
    await store.set({ [chatKey(chatId)]: chat, [KEYS.JOBS]: jobs });
  });
  void runJob(chatId, msgId);
  return { msgId };
}

async function handleStop({ chatId, msgId }) {
  const job = inflight.get(msgId);
  if (job) {
    job.controller.abort(); // runJob сам выставит статус stopped
    return {};
  }
  // Запроса в памяти нет (SW перезапускался) — помечаем вручную
  await withLock(async () => {
    const chat = await store.get(chatKey(chatId));
    const msg = chat?.messages.find((m) => m.id === msgId);
    if (msg && msg.status === 'pending') {
      msg.status = 'stopped';
      await store.set({ [chatKey(chatId)]: chat });
    }
    await removeJobUnlocked(msgId);
  });
  return {};
}


// ---------- База знаний ----------

// Индекс строится один раз и живёт в памяти SW; сбрасывается при изменении kb:* ключей
let kbIndexPromise = null;
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && Object.keys(changes).some((k) => k.startsWith('kb:'))) kbIndexPromise = null;
});

function getKbIndex() {
  kbIndexPromise ??= (async () => {
    const docs = await store.get(KB_KEYS.DOCS, []);
    if (!docs.length) return null;
    const data = await store.getMany(docs.map((d) => kbDocKey(d.id)));
    return buildIndex(docs.map((d) => ({ id: d.id, name: d.name, chunks: data[kbDocKey(d.id)] || [] })));
  })().catch((err) => {
    kbIndexPromise = null;
    throw err;
  });
  return kbIndexPromise;
}

// Текст для поиска: сообщение пользователя; если там только скриншот —
// сначала просим модель коротко переписать вопрос с картинки.
async function buildKbQuery(settings, chatId, msgId, signal) {
  const chat = await store.get(chatKey(chatId));
  const idx = chat?.messages.findIndex((m) => m.id === msgId) ?? -1;
  const lastUser = idx > 0 ? [...chat.messages.slice(0, idx)].reverse().find((m) => m.role === 'user') : null;
  if (!lastUser) return '';
  let query = lastUser.text || '';
  if (lastUser.imageIds?.length && query.length < 40) {
    await updateMessage(chatId, msgId, { phase: 'reading' });
    const data = await store.getMany(lastUser.imageIds.map(imgKey));
    const images = lastUser.imageIds.map((id) => data[imgKey(id)]).filter(Boolean);
    let transcript = '';
    try {
      await streamCompletion({
        settings,
        messages: [{ role: 'user', text: 'Перепиши текст с изображения.', images }],
        system: TRANSCRIBE_PROMPT,
        maxTokens: 400,
        raw: true,
        signal,
        onDelta: (d) => { transcript += d; }
      });
    } catch (err) {
      if (signal.aborted) throw err;
      console.warn('[ТПР-Эксперт] не удалось распознать текст для поиска:', err);
    }
    query = `${query}\n${transcript.replace(/<\/?think>/g, ' ')}`;
  }
  return query.trim();
}

async function retrieveKnowledge(settings, chatId, msgId, signal) {
  if (settings.useKb === false) return null;
  const index = await getKbIndex();
  if (!index) return null;
  const query = await buildKbQuery(settings, chatId, msgId, signal);
  if (!query) return null;
  // Для самого вопроса и картинки оставляем ≥ 1500 токенов, остальное — под фрагменты
  const room = effectiveContext(settings) - settings.maxTokens - LIMITS.SYSTEM_TOKENS_ESTIMATE - 1500;
  if (room < 300) return null;
  const hits = search(index, query);
  const ctx = formatContext(hits, Math.min(KB_LIMITS.MAX_TOKENS, room), LIMITS.CHARS_PER_TOKEN);
  return ctx.text ? ctx : null;
}

// ---------- Генерация ответа ----------

// Собирает историю для API: только сообщения до текущего ответа,
// без ошибочных ответов, с ограничением длины и количества картинок.
const estimateTokens = (text) => Math.ceil((text || '').length / LIMITS.CHARS_PER_TOKEN);

// Оставляет самые свежие сообщения, которые влезают в бюджет токенов.
// Для локальной модели это критично: контекст 4–16 тыс. токенов, и переполнение
// приводит к ошибке сервера или к тому, что модель «забывает» условие задачи.
function fitToBudget(msgs, settings, imageTurns, reserve = 0) {
  const budget = effectiveContext(settings) - settings.maxTokens - LIMITS.SYSTEM_TOKENS_ESTIMATE - reserve;
  if (budget <= 0) {
    throw new Error('Контекст модели меньше, чем «макс. токенов ответа» + системный промпт. Проверьте настройки.');
  }
  const imageOwners = new Set(
    msgs.filter((m) => m.role === 'user' && m.imageIds?.length).slice(-imageTurns).map((m) => m.id)
  );
  const kept = [];
  let used = 0;
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    const cost = estimateTokens(m.text) + 8 +
      (imageOwners.has(m.id) ? m.imageIds.length * LIMITS.IMAGE_TOKENS_ESTIMATE : 0);
    // Последнее сообщение пользователя берём всегда — без него запрос бессмыслен
    if (kept.length && used + cost > budget) break;
    kept.unshift(m);
    used += cost;
  }
  return kept;
}

// Влезет ли весь диалог вместе с новым сообщением в контекст модели.
// Если нет — handleSend открывает новый чат: иначе fitToBudget молча выкинул бы начало диалога,
// и модель «забыла» бы условие задачи. Заодно новый чат дешевле: история не тянется в каждый запрос.
function chatOverflows(chat, newText, newImageCount, settings) {
  const reserve = settings.useKb === false ? 0 : KB_LIMITS.MAX_TOKENS;
  const budget = effectiveContext(settings) - settings.maxTokens - LIMITS.SYSTEM_TOKENS_ESTIMATE - reserve;
  const imageTurns = settings.provider === 'local' ? LIMITS.IMAGE_TURNS_LOCAL : LIMITS.IMAGE_TURNS_IN_CONTEXT;
  const newCost = estimateTokens(newText) + 8 + newImageCount * LIMITS.IMAGE_TOKENS_ESTIMATE;
  // Само сообщение не влезает даже в пустой чат — новый чат не поможет, пусть сработает обычная обрезка
  if (budget <= 0 || newCost > budget) return false;

  const prior = chat.messages
    .filter((m) => m.role === 'user' || ((m.status === 'done' || m.status === 'stopped') && m.text.trim()))
    .slice(-(settings.historyLimit - 1));
  if (!prior.length) return false;
  // Картинки считаем только у последних сообщений — остальные в запрос всё равно не попадут
  const withImages = new Set(
    prior.filter((m) => m.role === 'user' && m.imageIds?.length).slice(-(imageTurns - (newImageCount ? 1 : 0))).map((m) => m.id)
  );
  let used = newCost;
  for (const m of prior) {
    used += estimateTokens(m.text) + 8 + (withImages.has(m.id) ? m.imageIds.length * LIMITS.IMAGE_TOKENS_ESTIMATE : 0);
  }
  return used > budget;
}

async function buildHistory(chatId, msgId, settings, knowledge = null) {
  const chat = await store.get(chatKey(chatId));
  if (!chat) throw new Error('Диалог удалён');
  const idx = chat.messages.findIndex((m) => m.id === msgId);
  if (idx < 0) throw new Error('Сообщение не найдено');

  const imageTurns = settings.provider === 'local' ? LIMITS.IMAGE_TURNS_LOCAL : LIMITS.IMAGE_TURNS_IN_CONTEXT;
  let msgs = chat.messages
    .slice(0, idx)
    .filter((m) => m.role === 'user' || ((m.status === 'done' || m.status === 'stopped') && m.text.trim()));
  msgs = msgs.slice(-settings.historyLimit);
  const reserve = knowledge ? estimateTokens(knowledge.text) : 0;
  msgs = fitToBudget(msgs, settings, imageTurns, reserve);
  while (msgs.length && msgs[0].role !== 'user') msgs.shift(); // API требуют начинать с user

  // Картинки шлём только из последних N сообщений: каждая стоит ~1 тыс. токенов
  const withImages = msgs.filter((m) => m.role === 'user' && m.imageIds?.length).slice(-imageTurns);
  const allowed = new Set(withImages.map((m) => m.id));
  const neededKeys = withImages.flatMap((m) => m.imageIds.map(imgKey));
  const imageData = neededKeys.length ? await store.getMany(neededKeys) : {};

  const out = [];
  for (const m of msgs) {
    let text = m.text || '';
    let images = [];
    if (m.role === 'user' && m.imageIds?.length) {
      if (allowed.has(m.id)) {
        images = m.imageIds.map((id) => imageData[imgKey(id)]).filter(Boolean);
      } else {
        text += `\n[Ранее было приложено изображений: ${m.imageIds.length}; опущены для экономии контекста]`;
      }
    }
    if (m.role === 'assistant' && m.status === 'stopped') text += '\n[ответ был прерван пользователем]';

    // Склеиваем подряд идущие сообщения одной роли (бывает после ошибок) — API требует чередования
    const prev = out[out.length - 1];
    if (prev && prev.role === m.role) {
      prev.text = [prev.text, text].filter(Boolean).join('\n\n');
      prev.images.push(...images);
    } else {
      out.push({ role: m.role, text, images });
    }
  }
  if (!out.length || out[out.length - 1].role !== 'user') throw new Error('Нет запроса пользователя');
  // Фрагменты лекций — только в текущий запрос, в сохранённый диалог они не попадают
  if (knowledge) {
    const last = out[out.length - 1];
    last.text = `${last.text || 'Решите задачу на изображении.'}\n\n---\n${knowledge.text}`;
  }
  return out;
}

function humanizeLocalError(err) {
  const msg = String(err.message || '');
  if (msg === 'LOCAL_UNREACHABLE') {
    return 'Локальный сервер не отвечает. Откройте LM Studio → Developer → Local Server и переведите статус в Running.';
  }
  if (/context|n_ctx|too long|exceeds/i.test(msg)) {
    return 'Не хватает контекста модели. Начните новый диалог или увеличьте Context Length при загрузке модели в LM Studio ' +
      `(и то же значение в настройках расширения). Подробности: ${msg}`;
  }
  if (/no models? loaded|not loaded|model.*not found|does not exist/i.test(msg) || err.status === 404) {
    return `Модель не загружена в LM Studio. Нажмите Load Model на вкладке Developer или проверьте название модели в настройках. (${msg})`;
  }
  if (/image|vision|multimodal/i.test(msg)) {
    return `Модель не принимает изображения — выберите модель с пометкой Vision. (${msg})`;
  }
  if (err.status === 401 || err.status === 403) {
    return 'Сервер требует авторизацию: вставьте токен LM Studio в настройках расширения (или выключите Require Authentication).';
  }
  return `Ошибка локального сервера: ${msg}`;
}

function humanizeError(err, provider) {
  if (provider === 'local' && err instanceof ApiError) return humanizeLocalError(err);
  if (err instanceof ApiError) {
    const msg = String(err.message || '');
    // Alibaba отвечает «Arrearage / account in good standing», DeepSeek — 402 «Insufficient Balance»
    if (err.status === 402 || /arrear|insufficient.?balance|good standing|free.?(tier|quota).*(exhaust|used)/i.test(msg)) {
      return `Закончился баланс или бесплатный лимит — пополните счёт у провайдера. (${msg})`;
    }
    if (provider === 'cloud' && (err.status === 404 || /model.*(not.?(found|exist|support))|invalid model/i.test(msg))) {
      return `Модель не найдена: проверьте её название и что ключ создан в том же регионе, что и адрес сервера. (${msg})`;
    }
    const s = err.status;
    if (s === 401 || s === 403) return `Неверный API-ключ или нет доступа к модели (${err.message})`;
    if (s === 404) return `Модель не найдена — проверьте название в настройках (${err.message})`;
    if (s === 413) return 'Запрос слишком большой — уменьшите изображения или начните новый диалог';
    if (s === 429) return `Превышен лимит запросов или исчерпана квота. Подождите и повторите (${err.message})`;
    if (s === 529 || s >= 500) return 'Сервер провайдера перегружен или недоступен, повторите позже';
    if (s === 400) return `Некорректный запрос: ${err.message}`;
    return err.message;
  }
  if (err?.name === 'TypeError') return 'Сетевая ошибка: нет соединения с API';
  return err?.message || String(err);
}

// Пишет промежуточный текст не чаще раза в FLUSH_MS: storage.set на каждый токен
// заспамил бы диск и onChanged в popup.
function createThrottledFlusher(chatId, msgId) {
  let latest = null;
  let timer = null;
  let chain = Promise.resolve();
  const write = () => {
    timer = null;
    const text = latest;
    chain = chain.then(() => updateMessage(chatId, msgId, { text })).catch(() => {});
  };
  return {
    push(text) {
      latest = text;
      if (!timer) timer = setTimeout(write, LIMITS.FLUSH_MS);
    },
    async flush() {
      if (timer) {
        clearTimeout(timer);
        write();
      }
      await chain;
    }
  };
}

async function bumpAttempts(msgId, chatId) {
  return withLock(async () => {
    const jobs = await store.get(KEYS.JOBS, []);
    let job = jobs.find((j) => j.msgId === msgId);
    if (!job) {
      job = { chatId, msgId, attempts: 0 };
      jobs.push(job);
    }
    job.attempts += 1;
    await store.set({ [KEYS.JOBS]: jobs });
    return job.attempts;
  });
}

// Текст ошибки «не хватило токенов» — с подсказкой под конкретного провайдера
function lengthErrorText(settings) {
  if (settings.provider === 'local') {
    return 'Модель не успела досчитать до ответа за лимит токенов. Увеличьте «Макс. токенов ответа» ' +
      '(и Context Length в LM Studio) или переключитесь в режим «Подробно».';
  }
  if (settings.deepThink) {
    return 'Модель слишком долго размышляла и не успела ответить. Выключите «Размышление» в настройках ' +
      'или увеличьте «Макс. токенов ответа».';
  }
  return 'Модель не успела дописать ответ за лимит токенов. Увеличьте «Макс. токенов ответа» в настройках.';
}

async function runJob(chatId, msgId) {
  if (inflight.has(msgId)) return; // защита от двойного запуска (resume + send)
  const controller = new AbortController();
  inflight.set(msgId, { controller, chatId });
  updateKeepAlive();

  let acc = '';
  let provider = null;
  let knowledge = null;
  const flusher = createThrottledFlusher(chatId, msgId);
  try {
    const attempts = await bumpAttempts(msgId, chatId);
    if (attempts > LIMITS.MAX_ATTEMPTS) throw new Error('Запрос несколько раз прерывался. Нажмите «Повторить».');

    const settings = await getSettings();
    provider = settings.provider;
    knowledge = await retrieveKnowledge(settings, chatId, msgId, controller.signal).catch((err) => {
      if (controller.signal.aborted) throw err;
      console.warn('[ТПР-Эксперт] база знаний недоступна:', err);
      return null;
    });
    await updateMessage(chatId, msgId, { phase: 'solving' });
    const messages = await buildHistory(chatId, msgId, settings, knowledge);
    // «Кратко»: промежуточный текст не показываем (там рассуждения и пересказ условия),
    // пользователь видит индикатор, а итог собирается из полного вывода.
    const short = settings.answerMode !== 'full';
    const { stopReason, hiddenOnly } = await streamCompletion({
      settings,
      messages,
      signal: controller.signal,
      raw: short,
      onDelta: (delta) => {
        acc += delta;
        if (!short) flusher.push(acc);
      }
    });
    await flusher.flush();

    let details = null;
    if (short) {
      const result = finalizeShortAnswer(acc);
      acc = result.text;
      details = result.details;
      if (!acc.trim() && stopReason === 'length') {
        throw new Error(lengthErrorText(settings));
      }
    }

    if (!acc.trim()) {
      if (stopReason === 'length' || hiddenOnly) {
        throw new Error(lengthErrorText(settings));
      }
      throw new Error('Модель вернула пустой ответ');
    }
    if (stopReason === 'length') acc += '\n\n_[Ответ обрезан: достигнут лимит токенов. Увеличьте его в настройках или напишите «продолжи».]_';
    if (knowledge?.used?.length) {
      const src = `Использованы материалы из базы знаний:\n${formatSources(knowledge.used)}`;
      details = details ? `${details}\n\n${src}` : src;
    }
    await updateMessage(chatId, msgId, { text: acc, details, phase: null, status: 'done', error: null, finishedAt: Date.now() }, true);
  } catch (err) {
    await flusher.flush().catch(() => {});
    if (controller.signal.aborted) {
      const shortMode = (await getSettings().catch(() => ({}))).answerMode !== 'full';
      await updateMessage(chatId, msgId, { text: shortMode ? '' : acc, status: 'stopped' }, true);
    } else {
      console.error('[ТПР-Эксперт] ошибка запроса:', err);
      const shortMode = (await getSettings().catch(() => ({}))).answerMode !== 'full';
      await updateMessage(chatId, msgId, { text: shortMode ? '' : acc, status: 'error', error: humanizeError(err, provider) }, true);
    }
  } finally {
    inflight.delete(msgId);
    await withLock(() => removeJobUnlocked(msgId)).catch(() => {});
    updateKeepAlive();
  }
}

// Восстановление после перезапуска SW / браузера: всё, что осталось в JOBS
// со статусом pending, запускается заново (частичный текст будет перегенерирован).
async function resumeJobs() {
  const jobs = await store.get(KEYS.JOBS, []);
  for (const job of jobs) {
    if (inflight.has(job.msgId)) continue;
    const chat = await store.get(chatKey(job.chatId));
    const msg = chat?.messages.find((m) => m.id === job.msgId);
    if (!msg || msg.status !== 'pending') {
      await withLock(() => removeJobUnlocked(job.msgId));
      continue;
    }
    void runJob(job.chatId, job.msgId);
  }
}


// ---------- Ответы на странице теста ----------
// popup (или горячая клавиша) → вставляем content/page.js во вкладку → он отдаёт вопросы →
// модель выбирает варианты → подсвечиваем. Состояние лежит в storage (KEYS.PAGE),
// поэтому popup можно закрыть: подсветка появится сама, а на иконке загорится значок.

const pageKey = (tabId) => `page:${tabId}`;

async function runInPage(tabId, command, arg) {
  await chrome.scripting.executeScript({ target: { tabId }, files: ['content/page.js'] });
  const [res] = await chrome.scripting.executeScript({
    target: { tabId },
    func: (cmd, a) => globalThis.__tprPage[cmd](a),
    args: [command, arg ?? null]
  });
  return res?.result;
}

function humanizePageError(err) {
  const msg = String(err?.message || err);
  if (/cannot access|cannot be scripted|chrome:\/\/|extensions gallery|permission|activeTab/i.test(msg)) {
    return 'Нет доступа к этой странице. Откройте тест, затем нажмите кнопку 🎯 в окне расширения ' +
      '(доступ выдаётся только по нажатию и пропадает после перехода на другую страницу).';
  }
  if (/no tab with id|tab.*closed/i.test(msg)) return 'Вкладка закрыта.';
  return msg;
}

async function setPageState(state) {
  await store.set({ [KEYS.PAGE]: { ...state, at: Date.now() } });
}

async function setBadge(tabId, text, color) {
  try {
    await chrome.action.setBadgeText({ tabId, text });
    if (color) await chrome.action.setBadgeBackgroundColor({ tabId, color });
  } catch {
    // вкладка могла закрыться — значок не важен
  }
}

// Общая часть ручного (🎯) и автоматического режима: вопросы → модель → разобранные ответы
async function solveQuestions(all, signal, onPhase) {
  const settings = await getSettings();
  // Бюджет: контекст − ответ − системный промпт − запас под базу знаний
  const kbReserve = settings.useKb === false ? 0 : 900;
  const room = effectiveContext(settings) - settings.maxTokens - 700 - kbReserve;
  if (room < 400) throw new Error('Слишком маленький контекст модели для вопросов со страницы. Увеличьте Context Length.');
  const questions = fitQuestions(all, Math.floor(room * LIMITS.CHARS_PER_TOKEN));

  let kbText = '';
  if (settings.useKb !== false) {
    try {
      const index = await getKbIndex();
      if (index) {
        const query = questions.map((q) => `${q.text}\n${q.options.join('\n')}`).join('\n').slice(0, 4000);
        kbText = formatContext(search(index, query), Math.min(kbReserve, KB_LIMITS.MAX_TOKENS), LIMITS.CHARS_PER_TOKEN).text;
      }
    } catch (err) {
      console.warn('[ТПР-Эксперт] база знаний недоступна:', err);
    }
  }

  await onPhase?.(questions);
  let raw = '';
  let stopReason;
  try {
    ({ stopReason } = await streamCompletion({
      settings,
      system: PAGE_PROMPT,
      raw: true,
      fast: true, // вопросы теста: без долгого размышления (DeepSeek), ответ нужен быстро
      signal,
      messages: [{ role: 'user', text: `${formatQuestions(questions)}${kbText ? `\n\n---\n${kbText}` : ''}`, images: [] }],
      onDelta: (d) => { raw += d; }
    }));
  } catch (err) {
    if (err instanceof ApiError) throw new Error(humanizeError(err, settings.provider));
    throw err;
  }

  const answers = parsePageAnswer(raw, questions);
  if (!answers?.length) {
    if (stopReason === 'length') {
      throw new Error('Модель не успела дописать ответы за лимит токенов. Увеличьте «Макс. токенов ответа» в настройках.');
    }
    console.warn('[ТПР-Эксперт] ответ модели без json:', raw);
    throw new Error('Модель ответила не в том формате. Нажмите ↻ или переключитесь на другую модель.');
  }
  return { questions, answers, found: all.length };
}

// Кнопка 🎯 в popup: показываем то же окошко на странице, что и автоответ (в тесте ничего не отмечается).
// Скрипты вставляются по activeTab, поэтому работает и на других сайтах с тестами.
async function handlePageSolve({ tabId }) {
  if (!Number.isInteger(tabId)) throw new Error('Не удалось определить вкладку');
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: ['content/page.js', 'content/auto.js'] });
    await chrome.scripting.executeScript({ target: { tabId }, func: () => globalThis.__tprRun?.(true) });
  } catch (err) {
    throw new Error(humanizePageError(err));
  }
  await store.remove(KEYS.PAGE);
  return { shown: true };
}

// ---------- Автоответ: окошко на странице теста ----------
// content/auto.js сам считывает вопросы при открытии страницы теста и присылает их сюда.
// Ответы кэшируются по тексту вопросов: обновление страницы или возврат к вопросу не тратит токены.

const PAGE_CACHE_KEY = 'pageCache';
const PAGE_CACHE_MAX = 200;

async function hashText(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].slice(0, 12).map((b) => b.toString(16).padStart(2, '0')).join('');
}

// Ядро автоответа: вопросы → кэш или модель → ответ для окошка на странице
async function runAuto(tabId, questions, force) {
  const settings = await getSettings();
  const model = `${settings.provider}:${settings.models?.[settings.provider] || ''}`;
  const hash = await hashText(`${model}\n${formatQuestions(questions)}`);

  const cache = (await store.get(PAGE_CACHE_KEY)) || {};
  if (!force && cache[hash]) {
    return { ...cache[hash], cached: true };
  }

  const key = `auto:${tabId}`;
  inflight.get(key)?.controller.abort(); // ушли на следующий вопрос — старый запрос не нужен
  const controller = new AbortController();
  inflight.set(key, { controller, chatId: null });
  updateKeepAlive();
  try {
    const { questions: solved, answers, found } = await solveQuestions(questions, controller.signal);
    const result = { answers, items: summarize(solved, answers), total: solved.length, found };
    await withLock(async () => {
      const fresh = (await store.get(PAGE_CACHE_KEY)) || {};
      fresh[hash] = { ...result, at: Date.now() };
      // Храним только последние PAGE_CACHE_MAX наборов вопросов
      const keys = Object.keys(fresh);
      if (keys.length > PAGE_CACHE_MAX) {
        keys.sort((a, b) => (fresh[a].at || 0) - (fresh[b].at || 0))
          .slice(0, keys.length - PAGE_CACHE_MAX)
          .forEach((k) => delete fresh[k]);
      }
      await store.set({ [PAGE_CACHE_KEY]: fresh });
    });
    return result;
  } catch (err) {
    if (controller.signal.aborted) return { stopped: true };
    return { error: humanizePageError(err) };
  } finally {
    if (inflight.get(key)?.controller === controller) inflight.delete(key);
    updateKeepAlive();
  }
}

// content/auto.js: страница теста открылась, вот вопросы → ответ уходит обратно в окошко
async function handlePageAuto({ questions, force, manual }, sender) {
  const tabId = sender?.tab?.id;
  if (!Number.isInteger(tabId)) throw new Error('Не удалось определить вкладку');
  if (!Array.isArray(questions) || !questions.length) throw new Error('На странице нет вопросов');
  const settings = await getSettings();
  if (settings.autoPage === false && !force && !manual) return { disabled: true };
  return runAuto(tabId, questions, force);
}

async function handlePageClear({ tabId }) {
  inflight.get(pageKey(tabId))?.controller.abort();
  try {
    await runInPage(tabId, 'clear');
  } catch (err) {
    console.warn('[ТПР-Эксперт] не удалось убрать подсветку:', err);
  }
  await store.remove(KEYS.PAGE);
  await setBadge(tabId, '');
  return {};
}

// Горячая клавиша (Alt+Shift+S): тоже даёт activeTab, как и нажатие на иконку
chrome.commands?.onCommand.addListener((command, tab) => {
  if (command === 'solve-page' && tab?.id != null) {
    handlePageSolve({ tabId: tab.id }).catch((err) => console.warn('[ТПР-Эксперт] горячая клавиша:', err.message));
  }
});

// Ушли со страницы — старое состояние неактуально (подсветка исчезла вместе со страницей)
chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.status !== 'loading') return;
  store.get(KEYS.PAGE).then((p) => {
    if (p?.tabId === tabId && p.state !== 'scanning' && p.state !== 'solving') return store.remove(KEYS.PAGE);
  }).catch(() => {});
});

// ---------- Роутинг сообщений ----------

const handlers = {
  [MSG.ENSURE_CHAT]: ensureCurrentChat,
  [MSG.NEW_CHAT]: newChat,
  [MSG.SWITCH_CHAT]: switchChat,
  [MSG.DELETE_CHAT]: deleteChat,
  [MSG.CLEAR_ALL]: clearAll,
  [MSG.SEND]: handleSend,
  [MSG.RETRY]: handleRetry,
  [MSG.STOP]: handleStop,
  [MSG.PAGE_SOLVE]: handlePageSolve,
  [MSG.PAGE_CLEAR]: handlePageClear,
  [MSG.PAGE_AUTO]: handlePageAuto
};

// Слушатель регистрируется синхронно на верхнем уровне — требование MV3,
// иначе событие, разбудившее SW, будет потеряно.
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id) return false;
  const handler = handlers[message?.type];
  if (!handler) return false;
  Promise.resolve()
    .then(() => handler(message, sender))
    .then((result) => sendResponse({ ok: true, ...(result || {}) }))
    .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
  return true; // ответ будет асинхронным
});

// При установке ничего не открываем: по умолчанию уже выбран DeepSeek, ключ берётся из my-key.txt.
// Если ключа нет — popup сам подскажет открыть настройки.

// Верхний уровень выполняется при каждом старте SW — этого достаточно
// и для пробуждения, и для запуска браузера.
resumeJobs().catch((err) => console.error('[ТПР-Эксперт] resume:', err));
