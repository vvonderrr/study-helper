import { KEYS, DEFAULT_SETTINGS } from './constants.js';

// Ключ DeepSeek из файла my-key.txt в папке расширения (вписывается один раз руками).
// Файл необязательный: нет файла или ключа — расширение работает как обычно, ключ берётся из настроек.
// Читаем через fetch, а не import: отсутствие файла не должно ломать запуск расширения.
let builtinKeyPromise = null;
export function loadBuiltinKey() {
  builtinKeyPromise ??= (async () => {
    try {
      const res = await fetch(chrome.runtime.getURL('my-key.txt'));
      if (!res.ok) return '';
      const text = await res.text();
      return text.match(/sk-[A-Za-z0-9._\-]{10,}/)?.[0] ?? '';
    } catch {
      return '';
    }
  })();
  return builtinKeyPromise;
}

export const store = {
  async get(key, fallback = null) {
    const res = await chrome.storage.local.get(key);
    return res[key] ?? fallback;
  },
  getMany(keys) {
    return chrome.storage.local.get(keys);
  },
  set(items) {
    return chrome.storage.local.set(items);
  },
  remove(keys) {
    return chrome.storage.local.remove(keys);
  }
};

// Настройки всегда возвращаются полными: недостающие поля берутся из DEFAULT_SETTINGS.
// Так старые сохранённые настройки не ломаются при добавлении новых полей.
export function normalizeSettings(raw, builtinKey = '') {
  const s = raw && typeof raw === 'object' ? { ...raw } : {};
  // Миграция с версии без режимов: старые значения по умолчанию слишком малы для
  // скрытых вычислений в режиме «Кратко». Значения, изменённые пользователем, не трогаем.
  if (s.answerMode === undefined) {
    if (s.maxTokens === 2048) s.maxTokens = DEFAULT_SETTINGS.maxTokens;
    if (s.temperature === 0.2) s.temperature = DEFAULT_SETTINGS.temperature;
  }
  const out = {
    ...DEFAULT_SETTINGS,
    ...s,
    apiKeys: { ...DEFAULT_SETTINGS.apiKeys, ...(s.apiKeys || {}) },
    models: { ...DEFAULT_SETTINGS.models, ...(s.models || {}) }
  };
  if (builtinKey && !out.apiKeys.cloud?.trim() && /api\.deepseek\.com/i.test(out.cloudBaseUrl || '')) {
    out.apiKeys.cloud = builtinKey;
  }
  return out;
}

export async function getSettings() {
  const [raw, builtinKey] = await Promise.all([store.get(KEYS.SETTINGS, {}), loadBuiltinKey()]);
  return normalizeSettings(raw, builtinKey);
}
