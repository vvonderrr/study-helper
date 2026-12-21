import { KEYS, MSG, DEFAULT_SETTINGS, CLOUD_PRESETS, needsKey, uid } from './lib/constants.js';
import { KB_KEYS, kbDocKey, chunkPages, buildIndex, search } from './lib/kb.js';
import { store, getSettings } from './lib/store.js';
import { listLocalModels, normalizeBaseUrl, pingCloud } from './lib/providers.js';

const $ = (id) => document.getElementById(id);
const form = $('form');
const statusEl = $('status');
const probeEl = $('localStatus');

function setStatus(text, ok = true) {
  statusEl.textContent = text;
  statusEl.className = `status ${ok ? 'ok' : 'err'}`;
  if (ok) setTimeout(() => { if (statusEl.textContent === text) statusEl.textContent = ''; }, 2500);
}

// Возвращает число в диапазоне или бросает ошибку с понятным текстом
function readNumber(id, min, max, label, integer = false) {
  const raw = $(id).value.trim();
  const n = Number(raw.replace(',', '.'));
  if (!raw || !Number.isFinite(n)) throw new Error(`«${label}»: введите число`);
  if (n < min || n > max) throw new Error(`«${label}»: допустимо от ${min} до ${max}`);
  return integer ? Math.round(n) : n;
}

const selectedProvider = () => form.querySelector('input[name=provider]:checked')?.value || DEFAULT_SETTINGS.provider;

// Секции неактивных провайдеров приглушаем, чтобы было видно, что сейчас используется
function highlightProvider() {
  const current = selectedProvider();
  document.querySelectorAll('section[data-provider]').forEach((s) => {
    s.classList.toggle('inactive', s.dataset.provider !== current);
  });
}

async function load() {
  const s = await getSettings();
  const radio = form.querySelector(`input[name=provider][value=${s.provider}]`);
  if (radio) radio.checked = true;
  $('cloudPreset').value = CLOUD_PRESETS[s.cloudPreset] ? s.cloudPreset : 'qwen';
  $('cloudBaseUrl').value = s.cloudBaseUrl;
  $('cloudModel').value = s.models.cloud;
  $('cloudKey').value = s.apiKeys.cloud;
  updateCloudHint();
  $('localBaseUrl').value = s.localBaseUrl;
  $('localModel').value = s.models.local;
  $('localKey').value = s.apiKeys.local;
  $('contextLength').value = s.contextLength;
  $('anthropicKey').value = s.apiKeys.anthropic;
  $('openaiKey').value = s.apiKeys.openai;
  $('anthropicModel').value = s.models.anthropic;
  $('openaiModel').value = s.models.openai;
  $('answerMode').value = s.answerMode === 'full' ? 'full' : 'short';
  $('temperature').value = s.temperature;
  $('maxTokens').value = s.maxTokens;
  $('historyLimit').value = s.historyLimit;
  $('useKb').checked = s.useKb !== false;
  $('deepThink').checked = s.deepThink === true;
  highlightProvider();
}

form.addEventListener('change', (e) => {
  if (e.target.name === 'provider') highlightProvider();
});

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const provider = selectedProvider();
    const settings = {
      provider,
      apiKeys: {
        local: $('localKey').value.trim(),
        cloud: $('cloudKey').value.trim(),
        anthropic: $('anthropicKey').value.trim(),
        openai: $('openaiKey').value.trim()
      },
      models: {
        local: $('localModel').value.trim() || DEFAULT_SETTINGS.models.local,
        cloud: $('cloudModel').value.trim(),
        anthropic: $('anthropicModel').value.trim() || DEFAULT_SETTINGS.models.anthropic,
        openai: $('openaiModel').value.trim() || DEFAULT_SETTINGS.models.openai
      },
      localBaseUrl: normalizeBaseUrl($('localBaseUrl').value || DEFAULT_SETTINGS.localBaseUrl),
      cloudPreset: $('cloudPreset').value,
      cloudBaseUrl: $('cloudBaseUrl').value.trim() ? normalizeBaseUrl($('cloudBaseUrl').value) : '',
      answerMode: $('answerMode').value === 'full' ? 'full' : 'short',
      useKb: $('useKb').checked,
      deepThink: $('deepThink').checked,
      contextLength: readNumber('contextLength', 2048, 262144, 'Контекст модели', true),
      temperature: readNumber('temperature', 0, 1, 'Температура'),
      maxTokens: readNumber('maxTokens', 256, 64000, 'Макс. токенов', true),
      historyLimit: readNumber('historyLimit', 2, 100, 'Сообщений в контексте', true)
    };
    if (settings.maxTokens + 1500 >= settings.contextLength) {
      throw new Error('«Макс. токенов ответа» слишком велик для такого контекста: на вопрос и историю места не останется');
    }
    if (provider === 'cloud') {
      if (!settings.cloudBaseUrl) throw new Error('Укажите адрес API облачного сервиса');
      if (!settings.models.cloud) throw new Error('Укажите модель облачного сервиса');
      if (!(await ensureHostPermission(settings.cloudBaseUrl))) {
        throw new Error('Без разрешения на доступ к этому адресу расширение не сможет отправлять запросы');
      }
    }
    await store.set({ [KEYS.SETTINGS]: settings });
    if (needsKey(provider) && !settings.apiKeys[provider]) {
      setStatus('Сохранено, но для выбранного провайдера не указан ключ', false);
    } else {
      setStatus('Сохранено');
    }
  } catch (err) {
    setStatus(err.message, false);
  }
});

// ---------- Облако ----------

for (const [id, preset] of Object.entries(CLOUD_PRESETS)) {
  $('cloudPreset').append(Object.assign(document.createElement('option'), { value: id, textContent: preset.title }));
}

function updateCloudHint() {
  const preset = CLOUD_PRESETS[$('cloudPreset').value];
  const hint = $('cloudKeysHint');
  hint.replaceChildren();
  if (preset?.keysUrl) {
    hint.append('Ключ создаётся здесь: ');
    hint.append(Object.assign(document.createElement('a'), { href: preset.keysUrl, target: '_blank', rel: 'noopener', textContent: preset.keysUrl }));
  } else {
    hint.textContent = 'Укажите адрес OpenAI-совместимого API (обычно заканчивается на /v1) и модель с поддержкой изображений.';
  }
}

// Выбор сервиса подставляет его адрес и модель (их можно поправить вручную)
$('cloudPreset').addEventListener('change', () => {
  const preset = CLOUD_PRESETS[$('cloudPreset').value];
  if (preset && $('cloudPreset').value !== 'custom') {
    $('cloudBaseUrl').value = preset.baseUrl;
    $('cloudModel').value = preset.model;
  }
  updateCloudHint();
});

// Адреса из пресетов разрешены в манифесте; для своего адреса Chrome спросит разрешение.
// Вызывать только из обработчика клика: permissions.request требует действия пользователя.
async function ensureHostPermission(baseUrl) {
  const origin = `${new URL(baseUrl).origin}/*`;
  try {
    if (await chrome.permissions.contains({ origins: [origin] })) return true;
    return await chrome.permissions.request({ origins: [origin] });
  } catch (err) {
    console.error(err);
    return false;
  }
}

$('checkCloud').addEventListener('click', async () => {
  const box = $('cloudStatus');
  const btn = $('checkCloud');
  const show = (ok, text) => {
    box.className = `probe ${ok ? 'ok' : 'err'}`;
    box.textContent = text;
  };
  const key = $('cloudKey').value.trim();
  const model = $('cloudModel').value.trim();
  let baseUrl;
  try {
    baseUrl = normalizeBaseUrl($('cloudBaseUrl').value);
  } catch (err) {
    show(false, err.message);
    return;
  }
  if (!key || !model) {
    show(false, 'Заполните ключ и модель.');
    return;
  }
  btn.disabled = true;
  btn.textContent = 'Проверяю…';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    if (!(await ensureHostPermission(baseUrl))) {
      show(false, 'Нет разрешения на доступ к этому адресу.');
      return;
    }
    const reply = await pingCloud({ baseUrl, apiKey: key, model, signal: controller.signal });
    show(true, `Работает. Модель ответила: «${String(reply).trim().slice(0, 40) || '…'}». Не забудьте сохранить настройки.`);
  } catch (err) {
    const s = err.status;
    let text = err.name === 'AbortError' ? 'Сервер не ответил за 20 секунд.' : err.message;
    if (s === 401 || s === 403) text = `Ключ не подошёл (${err.message}). Проверьте, что ключ создан в том же регионе, что и адрес API.`;
    else if (s === 402 || /arrear|balance|good standing/i.test(err.message)) text = `Нет средств на балансе (${err.message}).`;
    else if (s === 404 || /model/i.test(err.message)) text = `Модель не найдена или недоступна (${err.message}).`;
    show(false, text);
  } finally {
    clearTimeout(timer);
    btn.disabled = false;
    btn.textContent = 'Проверить ключ';
  }
});

// ---------- Проверка локального сервера ----------

function showProbe(ok, nodes) {
  probeEl.className = `probe ${ok ? 'ok' : 'err'}`;
  probeEl.replaceChildren(...nodes);
}

$('checkLocal').addEventListener('click', async () => {
  const btn = $('checkLocal');
  btn.disabled = true;
  btn.textContent = 'Проверяю…';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const models = await listLocalModels($('localBaseUrl').value || DEFAULT_SETTINGS.localBaseUrl, $('localKey').value.trim(), controller.signal);

    const datalist = $('localModels');
    datalist.replaceChildren(...models.map((id) => Object.assign(document.createElement('option'), { value: id })));

    if (!models.length) {
      showProbe(false, [document.createTextNode('Сервер отвечает, но список моделей пуст. Скачайте модель в LM Studio (вкладка Discover).')]);
      return;
    }
    const current = $('localModel').value.trim();
    const header = document.createTextNode(
      models.includes(current)
        ? `Подключено. Модель «${current}» доступна. Все модели (клик — выбрать):`
        : `Подключено, но модели «${current || '—'}» нет на сервере. Выберите из списка:`
    );
    const list = document.createElement('ul');
    for (const id of models) {
      const li = document.createElement('li');
      li.textContent = id;
      li.addEventListener('click', () => {
        $('localModel').value = id;
        setStatus('Модель выбрана — не забудьте сохранить');
      });
      list.append(li);
    }
    showProbe(models.includes(current), [header, list]);
  } catch (err) {
    const text = err.message === 'LOCAL_UNREACHABLE' || err.name === 'AbortError'
      ? 'Сервер не отвечает. В LM Studio: Developer → Local Server → статус Running, включите Enable CORS. Проверьте порт в адресе.'
      : err.status === 401 || err.status === 403
        ? 'Сервер требует авторизацию — вставьте токен LM Studio ниже.'
        : `Ошибка: ${err.message}`;
    showProbe(false, [document.createTextNode(text)]);
  } finally {
    clearTimeout(timer);
    btn.disabled = false;
    btn.textContent = 'Проверить подключение';
  }
});

// ---------- База знаний ----------

// pdf.js (≈1,7 МБ) грузим только когда пользователь добавляет PDF
let pdfModulePromise = null;
const loadPdfModule = () => (pdfModulePromise ??= import('./lib/pdf-import.js'));

const kbProgress = $('kbProgress');
function setKbProgress(text, ok = true) {
  kbProgress.textContent = text;
  kbProgress.className = `status ${ok ? 'ok' : 'err'}`;
}

const formatSize = (chars) => (chars > 10000 ? `${Math.round(chars / 1000)} тыс. символов` : `${chars} символов`);

// TXT/MD режем на «страницы» по ~3000 символов, чтобы в источниках был ориентир
function textToPages(text) {
  const pages = [];
  const parts = text.split('\f');
  let n = 1;
  for (const part of parts) {
    for (let i = 0; i < part.length; i += 3000) pages.push({ page: n++, text: part.slice(i, i + 3000) });
  }
  return pages;
}

async function importFile(file, index, total) {
  const prefix = total > 1 ? `[${index}/${total}] ` : '';
  const ext = file.name.toLowerCase().split('.').pop();
  let pages;
  if (ext === 'pdf' || file.type === 'application/pdf') {
    setKbProgress(`${prefix}${file.name}: открываю…`);
    const { extractPdfPages } = await loadPdfModule();
    pages = await extractPdfPages(file, (i, n) => setKbProgress(`${prefix}${file.name}: страница ${i} из ${n}`));
  } else if (['txt', 'md'].includes(ext) || file.type.startsWith('text/')) {
    pages = textToPages(await file.text());
  } else {
    throw new Error('поддерживаются только PDF, TXT и MD');
  }

  const chunks = chunkPages(pages);
  const chars = chunks.reduce((s, c) => s + c.t.length, 0);
  if (!chunks.length) {
    throw new Error('текст не найден. Похоже, это скан или фото страниц — такой PDF нужно сначала распознать (OCR)');
  }
  // Мало текста на страницу — вероятно, часть страниц сканы
  const lowText = pages.length > 1 && chars / pages.length < 150;

  const docs = await store.get(KB_KEYS.DOCS, []);
  const same = docs.find((d) => d.name === file.name);
  const id = uid();
  const entry = { id, name: file.name, pages: pages.length, chunks: chunks.length, chars, lowText, addedAt: Date.now() };
  // Сначала фрагменты, потом список: если запись прервётся, в списке не будет «битого» документа
  await store.set({ [kbDocKey(id)]: chunks });
  await store.set({ [KB_KEYS.DOCS]: [...docs.filter((d) => d.id !== same?.id), entry] });
  if (same) await store.remove(kbDocKey(same.id)); // повторная загрузка файла с тем же именем заменяет старый
  return entry;
}

$('kbAdd').addEventListener('click', () => $('kbFiles').click());
$('kbFiles').addEventListener('change', async () => {
  const files = [...$('kbFiles').files];
  $('kbFiles').value = '';
  if (!files.length) return;
  $('kbAdd').disabled = true;
  const errors = [];
  let added = 0;
  for (let i = 0; i < files.length; i++) {
    try {
      await importFile(files[i], i + 1, files.length);
      added++;
    } catch (err) {
      console.error(err);
      errors.push(`${files[i].name}: ${err.message}`);
    }
    await renderKbList();
  }
  $('kbAdd').disabled = false;
  if (errors.length) setKbProgress(`Добавлено: ${added}. Ошибки — ${errors.join('; ')}`, false);
  else setKbProgress(`Добавлено файлов: ${added}`);
});

let kbDeleteArmed = null;
async function renderKbList() {
  const docs = await store.get(KB_KEYS.DOCS, []);
  const list = $('kbList');
  list.replaceChildren();
  if (!docs.length) {
    const li = document.createElement('li');
    li.textContent = 'Пока пусто — добавьте PDF с лекциями или решёнными задачами.';
    li.className = 'kb-meta';
    list.append(li);
    return;
  }
  for (const d of docs) {
    const li = document.createElement('li');
    const name = Object.assign(document.createElement('span'), { className: 'kb-name', textContent: d.name, title: d.name });
    const meta = Object.assign(document.createElement('span'), {
      className: 'kb-meta',
      textContent: `${d.pages} стр. · ${d.chunks} фрагм. · ${formatSize(d.chars)}`
    });
    li.append(name, meta);
    if (d.lowText) {
      li.append(Object.assign(document.createElement('span'), {
        className: 'kb-warn',
        textContent: 'мало текста — часть страниц может быть сканом',
        title: 'Текст со сканированных страниц не извлекается'
      }));
    }
    const del = document.createElement('button');
    del.type = 'button';
    del.textContent = kbDeleteArmed === d.id ? 'Точно?' : 'Удалить';
    if (kbDeleteArmed === d.id) del.className = 'danger confirm';
    del.addEventListener('click', async () => {
      if (kbDeleteArmed !== d.id) {
        kbDeleteArmed = d.id;
        renderKbList();
        return;
      }
      kbDeleteArmed = null;
      const current = await store.get(KB_KEYS.DOCS, []);
      await store.set({ [KB_KEYS.DOCS]: current.filter((x) => x.id !== d.id) });
      await store.remove(kbDocKey(d.id));
      renderKbList();
    });
    li.append(del);
    list.append(li);
  }
}

$('useKb').addEventListener('change', async () => {
  const current = await getSettings();
  await store.set({ [KEYS.SETTINGS]: { ...current, useKb: $('useKb').checked } });
  setKbProgress($('useKb').checked ? 'База знаний включена' : 'База знаний выключена');
});

// Размышление включается/выключается сразу, без кнопки «Сохранить»
$('deepThink').addEventListener('change', async () => {
  const current = await getSettings();
  await store.set({ [KEYS.SETTINGS]: { ...current, deepThink: $('deepThink').checked } });
});

// Проверка поиска: видно, какие фрагменты получит модель на такой вопрос
$('kbTest').addEventListener('click', async () => {
  const box = $('kbResults');
  const query = $('kbQuery').value.trim();
  if (!query) return;
  const docs = await store.get(KB_KEYS.DOCS, []);
  const data = docs.length ? await store.getMany(docs.map((d) => kbDocKey(d.id))) : {};
  const index = buildIndex(docs.map((d) => ({ id: d.id, name: d.name, chunks: data[kbDocKey(d.id)] || [] })));
  const hits = search(index, query);
  box.classList.remove('hidden');
  box.className = `probe ${hits.length ? 'ok' : 'err'}`;
  box.replaceChildren();
  if (!hits.length) {
    box.textContent = docs.length ? 'Ничего подходящего не найдено.' : 'База знаний пуста.';
    return;
  }
  for (const h of hits) {
    const div = document.createElement('div');
    div.className = 'kb-hit';
    const head = document.createElement('b');
    head.textContent = `«${h.name}», стр. ${h.p} (релевантность ${h.score.toFixed(1)})`;
    const body = document.createElement('div');
    body.textContent = h.t.length > 300 ? `${h.t.slice(0, 300)}…` : h.t;
    div.append(head, body);
    box.append(div);
  }
});
$('kbQuery').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); $('kbTest').click(); }
});

document.querySelectorAll('.toggle').forEach((btn) => {
  btn.addEventListener('click', () => {
    const input = $(btn.dataset.target);
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    btn.textContent = show ? 'Скрыть' : 'Показать';
  });
});

// Двухшаговое подтверждение вместо confirm()
const clearBtn = $('clearAll');
let clearArmed = false;
let clearTimer = null;
function disarm() {
  clearArmed = false;
  clearBtn.classList.remove('confirm');
  clearBtn.textContent = 'Удалить все диалоги';
}
clearBtn.addEventListener('click', async () => {
  if (!clearArmed) {
    clearArmed = true;
    clearBtn.classList.add('confirm');
    clearBtn.textContent = 'Точно удалить всё? Нажмите ещё раз';
    clearTimer = setTimeout(disarm, 4000);
    return;
  }
  clearTimeout(clearTimer);
  disarm();
  try {
    const res = await chrome.runtime.sendMessage({ type: MSG.CLEAR_ALL });
    if (!res?.ok) throw new Error(res?.error || 'Ошибка');
    setStatus('Все диалоги удалены');
  } catch (err) {
    setStatus(err.message, false);
  }
});

load().catch((err) => setStatus(`Ошибка загрузки: ${err.message}`, false));
renderKbList().catch((err) => setKbProgress(`Ошибка базы знаний: ${err.message}`, false));
