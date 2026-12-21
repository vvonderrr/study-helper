// Общие константы и схема ключей chrome.storage.local.
// Каждый диалог и каждое изображение хранятся под отдельным ключом:
// при стриминге ответа перезаписывается только маленький объект диалога,
// а не мегабайты base64-картинок.

export const KEYS = Object.freeze({
  SETTINGS: 'settings',
  INDEX: 'chatIndex',        // [{ id, title, updatedAt }] — список диалогов, новые сверху
  CURRENT: 'currentChatId',  // id текущего диалога
  JOBS: 'pendingJobs',       // [{ chatId, msgId, attempts }] — незавершённые запросы к API
  PAGE: 'pageJob'            // состояние последнего «найти ответы на странице» (для popup)
});

export const chatKey = (id) => `chat:${id}`;
export const imgKey = (id) => `img:${id}`;
export const draftTextKey = (chatId) => `draft:${chatId}`;
export const draftImgKey = (chatId) => `draftimg:${chatId}`;

export const MSG = Object.freeze({
  ENSURE_CHAT: 'ENSURE_CHAT',
  NEW_CHAT: 'NEW_CHAT',
  SWITCH_CHAT: 'SWITCH_CHAT',
  DELETE_CHAT: 'DELETE_CHAT',
  CLEAR_ALL: 'CLEAR_ALL',
  SEND: 'SEND',
  RETRY: 'RETRY',
  STOP: 'STOP',
  PAGE_SOLVE: 'PAGE_SOLVE',
  PAGE_CLEAR: 'PAGE_CLEAR',
  PAGE_AUTO: 'PAGE_AUTO'        // content/auto.js: вопросы со страницы теста → ответ для окошка
});

export const LIMITS = Object.freeze({
  MAX_TEXT: 30000,                // символов в одном сообщении
  MAX_IMAGES: 5,                  // изображений в одном сообщении
  MAX_IMAGE_BYTES: 4.5 * 1024 * 1024, // после сжатия (у Anthropic лимит 5 МБ на картинку)
  MAX_FILE_BYTES: 25 * 1024 * 1024,   // исходный файл до сжатия
  MAX_IMAGE_SIDE: 1280,           // Qwen-VL: ~1 токен на 32×32 px → 1280×720 ≈ 900 токенов
  IMAGE_TURNS_IN_CONTEXT: 3,      // облачные модели: картинки из последних N сообщений с картинками
  IMAGE_TURNS_LOCAL: 1,           // локальная модель: только из последнего (контекст маленький)
  IMAGE_TOKENS_ESTIMATE: 1100,    // грубая оценка «стоимости» одной картинки в токенах
  SYSTEM_TOKENS_ESTIMATE: 1500,   // системный промпт ТПР (кратко/подробно)
  CHARS_PER_TOKEN: 2.5,           // кириллица токенизируется плотнее латиницы
  FLUSH_MS: 250,                  // как часто стриминг пишет промежуточный текст в storage
  KEEPALIVE_MS: 20000,            // пинг service worker (таймаут простоя — 30 с)
  MAX_ATTEMPTS: 3                 // сколько раз можно перезапускать запрос после гибели SW
});

export const ALLOWED_MIME = Object.freeze(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

export const PROVIDERS = Object.freeze({
  local: 'Локальная модель',
  cloud: 'Облако',
  anthropic: 'Claude',
  openai: 'OpenAI'
});

export const DEFAULT_SETTINGS = Object.freeze({
  provider: 'cloud',    // по умолчанию — DeepSeek (ключ берётся из my-key.txt, настраивать ничего не нужно)
  // local — токен нужен, только если в LM Studio включено Require Authentication
  apiKeys: { local: '', cloud: '', anthropic: '', openai: '' },
  models: { local: 'qwen/qwen3-vl-4b', cloud: 'deepseek-flash', anthropic: 'claude-sonnet-5-5', openai: 'gpt-4o' },
  cloudPreset: 'deepseek',
  cloudBaseUrl: 'https://api.deepseek.com',
  localBaseUrl: 'http://localhost:1234/v1', // LM Studio; для Ollama — http://localhost:11434/v1
  contextLength: 8192,  // должно совпадать с Context Length, выставленным при загрузке модели
  answerMode: 'short',
  autoPage: true,       // сам считывать вопросы на страницах теста СДО и показывать окошко с ответами
  useKb: true,          // подкладывать фрагменты лекций из базы знаний
  deepThink: false,     // DeepSeek: размышление перед ответом (точнее на сложных задачах, но дольше и дороже)
  temperature: 0.1,
  // Скрытые вычисления в <think> тоже тратят токены — нужен запас
  maxTokens: 3072,
  historyLimit: 12
});

// Готовые настройки облачных OpenAI-совместимых провайдеров.
// Их домены прописаны в host_permissions манифеста; для «своего» адреса разрешение запрашивается отдельно.
export const CLOUD_PRESETS = Object.freeze({
  qwen: {
    title: 'Qwen3-VL-Plus (Alibaba Cloud, Сингапур)',
    baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
    model: 'qwen3-vl-plus',
    keysUrl: 'https://modelstudio.console.alibabacloud.com/'
  },
  deepseek: {
    title: 'DeepSeek V4.1 Flash',
    baseUrl: 'https://api.deepseek.com',
    model: 'deepseek-flash',
    keysUrl: 'https://platform.deepseek.com/api_keys'
  },
  custom: { title: 'Другой OpenAI-совместимый сервис', baseUrl: '', model: '', keysUrl: '' }
});

// У облачных моделей контекст огромный, но держим запрос ≤ 32K токенов:
// у Qwen цена за токен вырастает, если запрос длиннее 32K.
export const CLOUD_CONTEXT = 32000;
export const effectiveContext = (settings) => (settings.provider === 'local' ? settings.contextLength : CLOUD_CONTEXT);

// Нужен ли ключ, чтобы отправлять запросы
export const needsKey = (provider) => provider !== 'local';

export function uid() {
  return crypto.randomUUID();
}
