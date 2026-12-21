// Извлечение текста из PDF через pdf.js (локальная копия в lib/vendor — MV3 запрещает удалённый код).
// Используется только на странице настроек: там есть DOM и можно запустить worker.

import * as pdfjs from './vendor/pdf.min.mjs';

pdfjs.GlobalWorkerOptions.workerSrc = chrome.runtime.getURL('lib/vendor/pdf.worker.min.mjs');

// Собирает текст страницы из фрагментов pdf.js.
// Почему не просто join: PDF хранит текст кусками с координатами, и пробелы между
// словами часто не записаны явно. Восстанавливаем их по зазору между кусками,
// а переносы строк — по смене вертикальной координаты.
function pageItemsToText(items) {
  let text = '';
  let lastY = null;
  let lastEndX = null;
  for (const item of items) {
    if (!('str' in item)) continue;
    const [, , , scaleY, x, y] = item.transform;
    const fontSize = Math.abs(scaleY) || 10;
    if (lastY !== null) {
      if (Math.abs(y - lastY) > fontSize * 0.5) {
        text += '\n';
      } else if (lastEndX !== null && x - lastEndX > fontSize * 0.15 && !text.endsWith(' ') && !item.str.startsWith(' ')) {
        text += ' ';
      }
    }
    text += item.str;
    if (item.hasEOL) text += '\n';
    lastY = y;
    lastEndX = x + (item.width || 0);
  }
  return text;
}

// → [{ page, text }]
export async function extractPdfPages(file, onProgress) {
  const data = new Uint8Array(await file.arrayBuffer());
  // В pdf.js 6 ресурсы освобождает задача загрузки (loadingTask.destroy), а не документ
  const loadingTask = pdfjs.getDocument({ data, isEvalSupported: false, disableFontFace: true, verbosity: pdfjs.VerbosityLevel.ERRORS });
  let doc;
  try {
    doc = await loadingTask.promise;
  } catch (err) {
    await loadingTask.destroy().catch(() => {});
    if (err?.name === 'PasswordException') throw new Error('PDF защищён паролем');
    throw new Error(`Не удалось открыть PDF: ${err?.message || err}`);
  }
  try {
    const pages = [];
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      const content = await page.getTextContent();
      pages.push({ page: i, text: pageItemsToText(content.items) });
      page.cleanup();
      onProgress?.(i, doc.numPages);
    }
    return pages;
  } finally {
    await loadingTask.destroy().catch(() => {});
  }
}
