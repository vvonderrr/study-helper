// Окно ответов: показывает последний результат автоответа из storage и обновляется само.
// Ничего не знает о странице теста — только читает KEYS 'autoResult'.
import { MSG } from './lib/constants.js';

const AUTO_KEY = 'autoResult';
const $ = (id) => document.getElementById(id);

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

function render(r) {
  const body = $('body');
  const foot = $('foot');
  $('btnRetry').disabled = !r?.questions?.length || r.state === 'solving';
  if (!r) {
    body.replaceChildren(el('div', 'status', 'Откройте страницу теста — ответ появится здесь.'));
    foot.textContent = '';
    return;
  }
  if (r.state === 'solving') {
    const n = r.total || r.questions?.length || 0;
    body.replaceChildren(el('div', 'status dots', n > 1 ? `Решаю ${n} вопросов` : 'Решаю'));
  } else if (r.state === 'error') {
    body.replaceChildren(el('div', 'error', r.error || 'Ошибка'));
  } else {
    const items = r.items || [];
    const ol = el('ol');
    for (const it of items) {
      const li = el('li', it.sure === false ? 'unsure' : it.sure === null ? 'none' : '');
      if (items.length > 1) li.append(el('span', 'q', it.q));
      li.append(el('span', 'a', it.a));
      ol.append(li);
    }
    body.replaceChildren(ol);
  }
  const parts = [];
  if (r.cached) parts.push('из кэша');
  if (r.found > r.total) parts.push(`решено ${r.total} из ${r.found}`);
  if (r.title) parts.push(r.title);
  foot.textContent = parts.join(' · ');
}

async function send(message) {
  try {
    const res = await chrome.runtime.sendMessage(message);
    if (!res?.ok) throw new Error(res?.error || 'Ошибка');
  } catch (err) {
    $('body').replaceChildren(el('div', 'error', err.message));
  }
}

$('btnRetry').addEventListener('click', () => send({ type: MSG.AUTO_RETRY }));
$('btnMin').addEventListener('click', async () => {
  try {
    const win = await chrome.windows.getCurrent();
    await chrome.windows.update(win.id, { state: 'minimized' });
  } catch {
    // свернуть не удалось — окно можно свернуть обычной кнопкой Windows
  }
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes[AUTO_KEY]) render(changes[AUTO_KEY].newValue);
});
chrome.storage.local.get(AUTO_KEY).then((res) => render(res[AUTO_KEY]));
