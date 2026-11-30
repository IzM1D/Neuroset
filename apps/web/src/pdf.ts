import { getDocument, GlobalWorkerOptions, type PDFPageProxy } from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { attachmentBlob } from './attachments';
import type { ApiContentPart, FileAttachment } from './types';

GlobalWorkerOptions.workerSrc = workerUrl;

export interface PdfInput {
  images: ApiContentPart[];
  text?: ApiContentPart;
}

async function renderPage(page: PDFPageProxy, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  const { width, height } = page.getViewport({ scale: 1 });
  const viewport = page.getViewport({ scale: Math.min(3, 1920 / Math.max(width, height)) });
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.ceil(viewport.width));
  canvas.height = Math.max(1, Math.ceil(viewport.height));
  const task = page.render({ canvas, viewport });
  const stop = () => task.cancel();
  signal.addEventListener('abort', stop, { once: true });
  try {
    await task.promise;
    signal.throwIfAborted();
    const image = canvas.toDataURL('image/jpeg', 0.85);
    if (image === 'data:,') throw new Error('Не удалось сохранить изображение страницы.');
    return image;
  } finally {
    signal.removeEventListener('abort', stop);
    canvas.width = canvas.height = 0;
  }
}

export async function readPdf(attachment: FileAttachment, signal: AbortSignal): Promise<PdfInput> {
  signal.throwIfAborted();
  const blob = await attachmentBlob(attachment);
  const data = await blob.arrayBuffer();
  signal.throwIfAborted();
  const assets = new URL(`${import.meta.env.BASE_URL}pdfjs/`, document.baseURI);
  const loading = getDocument({
    data,
    cMapUrl: new URL('cmaps/', assets).href,
    iccUrl: new URL('iccs/', assets).href,
    standardFontDataUrl: new URL('standard_fonts/', assets).href,
    wasmUrl: new URL('wasm/', assets).href,
  });
  const stop = () => { void loading.destroy().catch(() => {}); };
  signal.addEventListener('abort', stop, { once: true });

  const images: ApiContentPart[] = [];
  const pagesWithText: string[] = [];
  try {
    const pdf = await loading.promise;
    for (let number = 1; number <= pdf.numPages; number++) {
      signal.throwIfAborted();
      const page = await pdf.getPage(number);
      const url = await renderPage(page, signal);
      images.push({ type: 'text', text: `PDF «${attachment.name}», страница ${number} из ${pdf.numPages}` },
        { type: 'image_url', image_url: { url } });
      const content = await page.getTextContent().catch(() => undefined);
      const text = content?.items.map(item => 'str' in item ? item.str + (item.hasEOL ? '\n' : ' ') : '').join('').trim();
      if (text) pagesWithText.push(`Страница ${number}\n${text}`);
      page.cleanup();
    }
    signal.throwIfAborted();
    if (!images.length) throw new Error('В документе нет страниц.');
    return { images, ...(pagesWithText.length === pdf.numPages ? {
      text: { type: 'text', text: `Текст PDF «${attachment.name}». Изображения страниц недоступны.\n\n${pagesWithText.join('\n\n')}` },
    } : {}) };
  } catch (error) {
    signal.throwIfAborted();
    throw new Error(`Не удалось прочитать PDF «${attachment.name}» в браузере. ${error instanceof Error ? error.message : ''}`.trim());
  } finally {
    signal.removeEventListener('abort', stop);
    if (!signal.aborted) await loading.destroy().catch(() => {});
  }
}
