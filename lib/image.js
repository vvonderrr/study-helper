// Подготовка изображений перед сохранением и отправкой:
// уменьшаем до MAX_IMAGE_SIDE по большей стороне и сжимаем.
// Зачем: модели всё равно ужимают картинку до ~1.5 тыс. px, а лишние мегабайты
// раздувают storage, IPC popup→SW и тело запроса.

import { LIMITS, ALLOWED_MIME } from './constants.js';

const PASS_THROUGH = ['image/png', 'image/jpeg', 'image/webp'];

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const res = String(reader.result);
      resolve(res.slice(res.indexOf(',') + 1));
    };
    reader.onerror = () => reject(new Error('Не удалось прочитать файл'));
    reader.readAsDataURL(blob);
  });
}

export async function prepareImage(file) {
  if (!(file instanceof Blob)) throw new Error('Это не файл');
  if (!file.type.startsWith('image/')) throw new Error('Это не изображение');
  if (file.size > LIMITS.MAX_FILE_BYTES) throw new Error('Файл больше 25 МБ');

  let bitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    throw new Error('Не удалось декодировать изображение');
  }

  try {
    const { width, height } = bitmap;
    const scale = Math.min(1, LIMITS.MAX_IMAGE_SIDE / Math.max(width, height));

    // Уже подходящая картинка — отдаём как есть, без потери качества
    if (scale === 1 && PASS_THROUGH.includes(file.type) && file.size <= LIMITS.MAX_IMAGE_BYTES) {
      return { mime: file.type, base64: await blobToBase64(file), width, height };
    }

    const w = Math.max(1, Math.round(width * scale));
    const h = Math.max(1, Math.round(height * scale));
    const canvas = new OffscreenCanvas(w, h);
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas недоступен');
    // Белый фон: прозрачность при переходе в JPEG стала бы чёрной
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, w, h);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(bitmap, 0, 0, w, h);

    // PNG сохраняет резкость текста и таблиц (типичный скрин задачи),
    // если он слишком тяжёлый — пробуем JPEG с убывающим качеством.
    let blob = await canvas.convertToBlob({ type: 'image/png' });
    for (const quality of [0.92, 0.8, 0.65]) {
      if (blob.size <= LIMITS.MAX_IMAGE_BYTES) break;
      blob = await canvas.convertToBlob({ type: 'image/jpeg', quality });
    }
    if (blob.size > LIMITS.MAX_IMAGE_BYTES) throw new Error('Изображение слишком большое даже после сжатия');
    if (!ALLOWED_MIME.includes(blob.type)) throw new Error('Не удалось перекодировать изображение');

    return { mime: blob.type, base64: await blobToBase64(blob), width: w, height: h };
  } finally {
    bitmap.close();
  }
}
