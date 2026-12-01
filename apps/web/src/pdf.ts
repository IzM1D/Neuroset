import { getDocument, GlobalWorkerOptions, type PDFPageProxy } from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { attachmentBlob } from './attachments';
import type { ApiContentPart, FileAttachment } from './types';

GlobalWorkerOptions.workerSrc = workerUrl;

export interface PdfInput {
  images: ApiContentPart[];
  text?: ApiContentPart;
}

async function renderPage(page: PDFPageProxy, signal: AbortSignal, maxSide: number): Promise<string> {
  signal.throwIfAborted();
  const { width, height } = page.getViewport({ scale: 1 });
  const viewport = page.getViewport({ scale: Math.min(3, maxSide / Math.max(width, height)) });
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

export interface PdfPage {
  number: number;
  total: number;
  image: string;
  text?: string;
}

export async function* readPdfPages(attachment: FileAttachment, signal: AbortSignal, maxSide = 1920): AsyncGenerator<PdfPage> {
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

  try {
    const pdf = await loading.promise;
    if (!pdf.numPages) throw new Error('В документе нет страниц.');
    for (let number = 1; number <= pdf.numPages; number++) {
      signal.throwIfAborted();
      const page = await pdf.getPage(number);
      const image = await renderPage(page, signal, maxSide);
      const content = await page.getTextContent().catch(() => undefined);
      const text = content?.items.map(item => 'str' in item ? item.str + (item.hasEOL ? '\n' : ' ') : '').join('').trim();
      signal.throwIfAborted();
      yield { number, total: pdf.numPages, image, text };
      page.cleanup();
    }
  } catch (error) {
    signal.throwIfAborted();
    throw new Error(`Не удалось прочитать PDF «${attachment.name}» в браузере. ${error instanceof Error ? error.message : ''}`.trim());
  } finally {
    signal.removeEventListener('abort', stop);
    if (!signal.aborted) await loading.destroy().catch(() => {});
  }
}

export async function readPdf(attachment: FileAttachment, signal: AbortSignal): Promise<PdfInput> {
  const images: ApiContentPart[] = [];
  const pagesWithText: string[] = [];
  let total = 0;
  for await (const page of readPdfPages(attachment, signal)) {
    total = page.total;
    images.push({ type: 'text', text: `PDF «${attachment.name}», страница ${page.number} из ${total}` },
      { type: 'image_url', image_url: { url: page.image } });
    if (page.text) pagesWithText.push(`Страница ${page.number}\n${page.text}`);
  }
  return { images, ...(pagesWithText.length === total ? {
    text: { type: 'text', text: `Текст PDF «${attachment.name}». Изображения страниц недоступны.\n\n${pagesWithText.join('\n\n')}` },
  } : {}) };
}
