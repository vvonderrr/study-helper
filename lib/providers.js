// Клиенты Anthropic Messages API и OpenAI Chat Completions API со стримингом (SSE).
// Единый интерфейс: streamCompletion({ settings, messages, signal, onDelta }) → { stopReason }.
// messages: [{ role: 'user'|'assistant', text: string, images: [{ mime, base64 }] }]
// Роли уже нормализованы вызывающей стороной: чередуются и начинаются с user.

import { getSystemPrompt } from './prompt.js';

const ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages';
const OPENAI_URL = 'https://api.openai.com/v1/chat/completions';

export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

// Разбор Server-Sent Events: отдаёт содержимое каждой строки "data: ...".
// Буфер нужен потому, что сетевой чанк может оборваться посреди строки.
async function* readSSE(response) {
  if (!response.body) throw new ApiError(0, 'Пустое тело ответа');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nl;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).replace(/\r$/, '');
        buffer = buffer.slice(nl + 1);
        if (line.startsWith('data:')) yield line.slice(5).trim();
      }
    }
    buffer += decoder.decode();
    const tail = buffer.trim();
    if (tail.startsWith('data:')) yield tail.slice(5).trim();
  } finally {
    reader.releaseLock();
  }
}

async function ensureOk(response) {
  if (response.ok) return;
  let message = response.statusText || `HTTP ${response.status}`;
  try {
    const data = await response.json();
    message = data?.error?.message || data?.message || JSON.stringify(data);
  } catch {
    // тело не JSON — оставляем statusText
  }
  throw new ApiError(response.status, message);
}

function parseJson(data) {
  try {
    return JSON.parse(data);
  } catch {
    return null;
  }
}

// ---------- Anthropic ----------

function toAnthropicMessage(m) {
  const content = [];
  for (const img of m.images || []) {
    content.push({ type: 'image', source: { type: 'base64', media_type: img.mime, data: img.base64 } });
  }
  if (m.text) content.push({ type: 'text', text: m.text });
  // API не принимает пустой content
  if (!content.length) content.push({ type: 'text', text: '…' });
  return { role: m.role, content };
}

async function streamAnthropic({ settings, messages, signal, onDelta, raw = false, system = null, maxTokens = null }) {
  const apiKey = settings.apiKeys.anthropic?.trim();
  if (!apiKey) throw new ApiError(401, 'Не указан API-ключ Anthropic');

  const body = {
    model: settings.models.anthropic,
    max_tokens: maxTokens ?? settings.maxTokens,
    system: system ?? getSystemPrompt(settings.answerMode),
    stream: true,
    messages: messages.map(toAnthropicMessage)
  };
  if (typeof settings.temperature === 'number') body.temperature = settings.temperature;

  const response = await fetch(ANTHROPIC_URL, {
    method: 'POST',
    signal,
    headers: {
      'content-type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
      // Запрос идёт с origin chrome-extension://, API требует явного согласия на браузерный доступ
      'anthropic-dangerous-direct-browser-access': 'true'
    },
    body: JSON.stringify(body)
  });
  await ensureOk(response);

  // raw: вывод отдаётся как есть (режим «Кратко» разбирает его целиком в answer.js)
  const filter = raw ? { push: onDelta, end: () => false } : createThinkFilter(onDelta);
  let stopReason = null;
  for await (const data of readSSE(response)) {
    const evt = parseJson(data);
    if (!evt) continue;
    if (evt.type === 'content_block_delta' && evt.delta?.type === 'text_delta') {
      filter.push(evt.delta.text);
    } else if (evt.type === 'message_delta' && evt.delta?.stop_reason) {
      stopReason = evt.delta.stop_reason;
    } else if (evt.type === 'error') {
      const status = evt.error?.type === 'overloaded_error' ? 529 : 500;
      throw new ApiError(status, evt.error?.message || 'Ошибка в потоке ответа');
    }
  }
  const hiddenOnly = filter.end();
  return { stopReason: stopReason === 'max_tokens' ? 'length' : stopReason, hiddenOnly };
}

// ---------- OpenAI ----------

// detail поддерживает только OpenAI; другие сервисы на незнакомое поле могут ответить ошибкой
function toOpenAIMessage(m, withDetail = false) {
  if (m.role === 'assistant') return { role: 'assistant', content: m.text || '…' };
  const content = [];
  if (m.text) content.push({ type: 'text', text: m.text });
  for (const img of m.images || []) {
    const imageUrl = { url: `data:${img.mime};base64,${img.base64}` };
    if (withDetail) imageUrl.detail = 'high';
    content.push({ type: 'image_url', image_url: imageUrl });
  }
  if (!content.length) content.push({ type: 'text', text: '…' });
  return { role: 'user', content };
}

// Reasoning-модели (o1/o3/o4, gpt-5…) не принимают temperature ≠ 1
const isReasoningModel = (model) => /^(o\d|gpt-5)/i.test(model);

// Thinking-модели (Qwen3 *-Thinking и др.) в локальных серверах иногда отдают
// рассуждения прямо в content внутри <think>…</think>. Пользователю показываем только ответ.
// Фильтр потоковый: тег может разрезаться между чанками, поэтому держим хвост буфера.
export function createThinkFilter(onText) {
  const OPEN = '<think>';
  const CLOSE = '</think>';
  let inThink = false;
  let buf = '';
  let hidden = '';
  let visible = false;
  const emit = (t) => {
    if (!t) return;
    if (inThink) {
      hidden += t;
    } else {
      // Пробелы и переводы строк сразу после </think> не показываем
      const out = visible ? t : t.replace(/^\s+/, '');
      if (out) { visible = true; onText(out); }
    }
  };
  return {
    push(chunk) {
      buf += chunk;
      while (buf) {
        const tag = inThink ? CLOSE : OPEN;
        const idx = buf.indexOf(tag);
        if (idx >= 0) {
          if (idx > 0) emit(buf.slice(0, idx));
          buf = buf.slice(idx + tag.length);
          inThink = !inThink;
          continue;
        }
        // Тег не найден: всё, кроме возможного начала тега в конце, можно отдавать
        let keep = 0;
        for (let k = Math.min(tag.length - 1, buf.length); k > 0; k--) {
          if (tag.startsWith(buf.slice(-k))) { keep = k; break; }
        }
        if (buf.length > keep) emit(buf.slice(0, buf.length - keep));
        buf = buf.slice(buf.length - keep);
        break;
      }
    },
    // Возвращает true, если пользователю так ничего и не показали
    end() {
      emit(buf);
      buf = '';
      if (visible) return false;
      // Модель не закрыла </think> или забыла вывести ответ после него —
      // достаём последнюю строку «Ответ: …» из скрытых вычислений
      let lastIdx = -1;
      for (const match of hidden.matchAll(/\*{0,2}Ответ\*{0,2}\s*:/gi)) lastIdx = match.index;
      if (lastIdx < 0) return true;
      inThink = false;
      emit(hidden.slice(lastIdx).trim());
      return !visible;
    }
  };
}

// Общий клиент OpenAI-совместимого API: и облачный OpenAI, и LM Studio / Ollama.
// DeepSeek V4: размышление включено по умолчанию и тратит лимит токенов ответа.
// Для вопросов со страницы (fast) его выключаем — ответ приходит в разы быстрее, что важно при таймере теста.
const isDeepSeek = (url) => /(^|\/\/|\.)api\.deepseek\.com/i.test(url || '');
const DEEPSEEK_THINKING_MIN_TOKENS = 16384; // с размышлением: большой запас, иначе на сложной задаче ответ обрывается
const DEEPSEEK_PLAIN_MIN_TOKENS = 4096;     // без размышления: хватает на скрытый расчёт в режиме «Кратко»

async function streamOpenAICompatible({ url, apiKey, model, settings, messages, signal, onDelta, local, flavor = 'openai', raw = false, system = null, maxTokens = null, fast = false }) {
  const body = {
    model,
    stream: true,
    messages: [{ role: 'system', content: system ?? getSystemPrompt(settings.answerMode) }, ...messages.map((m) => toOpenAIMessage(m, flavor === 'openai'))]
  };
  // max_completion_tokens понимает только OpenAI; локальные серверы, Qwen и DeepSeek — классический max_tokens
  let limit = maxTokens ?? settings.maxTokens;
  if (isDeepSeek(url)) {
    if (fast) {
      body.thinking = { type: 'disabled' };
      // Режим JSON-вывода: модель обязана вернуть корректный JSON (в промпте есть слово «json» — это требование API)
      body.response_format = { type: 'json_object' };
    }
    else if (settings.deepThink) {
      limit = Math.max(limit, DEEPSEEK_THINKING_MIN_TOKENS); // размышление тоже тратит токены ответа
    } else {
      body.thinking = { type: 'disabled' }; // по умолчанию в чате тоже без размышления: быстрее и без обрыва
      limit = Math.max(limit, DEEPSEEK_PLAIN_MIN_TOKENS);
    }
  }
  if (flavor === 'openai') body.max_completion_tokens = limit;
  else body.max_tokens = limit;
  if ((flavor !== 'openai' || !isReasoningModel(model)) && typeof settings.temperature === 'number') {
    body.temperature = settings.temperature;
  }

  const headers = { 'content-type': 'application/json' };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;

  let response;
  try {
    response = await fetch(url, { method: 'POST', signal, headers, body: JSON.stringify(body) });
  } catch (err) {
    if (local && err?.name !== 'AbortError') throw new ApiError(0, 'LOCAL_UNREACHABLE');
    throw err;
  }
  await ensureOk(response);

  // raw: вывод отдаётся как есть (режим «Кратко» разбирает его целиком в answer.js)
  const filter = raw ? { push: onDelta, end: () => false } : createThinkFilter(onDelta);
  let stopReason = null;
  for await (const data of readSSE(response)) {
    if (data === '[DONE]') break;
    const evt = parseJson(data);
    if (!evt) continue;
    if (evt.error) throw new ApiError(500, evt.error.message || evt.error || 'Ошибка в потоке ответа');
    const choice = evt.choices?.[0];
    // delta.reasoning_content / delta.reasoning — рассуждения thinking-моделей, их не показываем
    if (choice?.delta?.content) filter.push(choice.delta.content);
    if (choice?.finish_reason) stopReason = choice.finish_reason;
  }
  const nothingShown = filter.end();
  return { stopReason, hiddenOnly: nothingShown };
}

export function normalizeBaseUrl(raw) {
  const value = String(raw || '').trim().replace(/\/+$/, '');
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new ApiError(400, 'Некорректный адрес локального сервера');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ApiError(400, 'Адрес сервера должен начинаться с http:// или https://');
  }
  return value;
}

// Список моделей сервера (GET /v1/models) — для выпадающего списка в настройках
export async function listLocalModels(baseUrl, apiKey, signal) {
  const url = `${normalizeBaseUrl(baseUrl)}/models`;
  const headers = apiKey ? { authorization: `Bearer ${apiKey}` } : {};
  let response;
  try {
    response = await fetch(url, { headers, signal });
  } catch {
    throw new ApiError(0, 'LOCAL_UNREACHABLE');
  }
  await ensureOk(response);
  const data = await response.json();
  return (data?.data || []).map((m) => m.id).filter(Boolean);
}

export function streamCompletion(params) {
  const { settings } = params;
  switch (settings.provider) {
    case 'anthropic':
      return streamAnthropic(params);
    case 'openai': {
      const apiKey = settings.apiKeys.openai?.trim();
      if (!apiKey) throw new ApiError(401, 'Не указан API-ключ OpenAI');
      return streamOpenAICompatible({ ...params, url: OPENAI_URL, apiKey, model: settings.models.openai, local: false, flavor: 'openai' });
    }
    case 'cloud': {
      const apiKey = settings.apiKeys.cloud?.trim();
      if (!apiKey) throw new ApiError(401, 'Не указан API-ключ облачного провайдера');
      if (!settings.models.cloud?.trim()) throw new ApiError(400, 'Не указана модель облачного провайдера');
      return streamOpenAICompatible({
        ...params,
        url: `${normalizeBaseUrl(settings.cloudBaseUrl)}/chat/completions`,
        apiKey,
        model: settings.models.cloud.trim(),
        local: false,
        flavor: 'compatible'
      });
    }
    case 'local':
      return streamOpenAICompatible({
        ...params,
        url: `${normalizeBaseUrl(settings.localBaseUrl)}/chat/completions`,
        apiKey: settings.apiKeys.local?.trim() || '',
        model: settings.models.local,
        local: true,
        flavor: 'compatible'
      });
    default:
      throw new ApiError(400, `Неизвестный провайдер: ${settings.provider}`);
  }
}

// Проверка облачного провайдера: крошечный запрос (≈ 20 токенов) — проверяет и ключ, и название модели
export async function pingCloud({ baseUrl, apiKey, model, signal }) {
  const url = `${normalizeBaseUrl(baseUrl)}/chat/completions`;
  let response;
  try {
    response = await fetch(url, {
      method: 'POST',
      signal,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model,
        max_tokens: 5,
        messages: [{ role: 'user', content: 'Ответь одним словом: да' }],
        // иначе DeepSeek потратит 5 токенов на размышление и вернёт пустой ответ
        ...(isDeepSeek(url) ? { thinking: { type: 'disabled' } } : {})
      })
    });
  } catch (err) {
    if (err?.name === 'AbortError') throw err;
    throw new ApiError(0, 'Нет соединения с сервером. Проверьте адрес и интернет.');
  }
  await ensureOk(response);
  const data = await response.json();
  return data?.choices?.[0]?.message?.content ?? '';
}
