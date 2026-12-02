import { expect, test, type Page } from '@playwright/test';

async function configure(page: Page, debugMode = false) {
  await page.route('https://api.example.test/v1/models', route => route.fulfill({ json: { data: [{ id: 'test-model' }, { id: 'gpt-image-2' }] } }));
  await page.goto('./');
  await page.getByRole('button', { name: 'Подключить модель' }).click();
  await page.getByLabel('Адрес API').fill('https://api.example.test/v1');
  await page.getByLabel('API-ключ', { exact: true }).fill('test-key');
  await page.getByLabel('Модель', { exact: true }).fill('test-model');
  if (debugMode) await page.getByRole('switch', { name: 'Режим отладки' }).check();
  await page.getByRole('button', { name: 'Сохранить настройки' }).click();
}

test('typesets formulas in headings and numbered solutions while preserving code and prices', async ({ page }) => {
  const answer = [
    '## Решение',
    '',
    '**Ответы для ввода по порядку: 110; 15; 0,14; 4,09.**',
    '',
    String.raw`1. **Тангенс угла наклона: \(0{,}14\).** Используем отношение проекций:`,
    String.raw`   \[`,
    String.raw`   \tan\alpha=\frac{15}{110}\approx0{,}14.`,
    String.raw`   \]`,
    '',
    'Пример кода: ' + '`\\(x\\)`' + '. Цены: $10 и $20.',
  ].join('\n');
  await configure(page);
  await page.route('https://api.example.test/v1/chat/completions', route =>
    route.fulfill({ json: { choices: [{ message: { content: answer }, finish_reason: 'stop' }] } }));
  await page.getByRole('textbox', { name: 'Сообщение', exact: true }).fill('Реши задачу про мост');
  await page.getByRole('button', { name: 'Отправить сообщение' }).click();
  const response = page.locator('.message-assistant .markdown');
  await expect(response.getByRole('heading', { name: 'Решение' })).toBeVisible();
  await expect(response.locator('strong').first()).toHaveText('Ответы для ввода по порядку: 110; 15; 0,14; 4,09.');
  await expect(response.locator('li strong .katex-html')).toBeVisible();
  await expect(response.locator('li .katex-display mfrac')).toHaveCount(1);
  await expect(response.locator('code')).toHaveText('\\(x\\)');
  await expect(response).toContainText('Цены: $10 и $20.');
  await page.reload();
  await expect(response.locator('li .katex-display .katex-html')).toBeVisible();
});

test('ultra effort persists and continues a truncated document in the same message', async ({ page }) => {
  await configure(page);
  const toggle = page.getByRole('button', { name: 'Ультра-размышления' });
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await toggle.click();
  await page.reload();
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  let requests = 0;
  await page.route('https://api.example.test/v1/chat/completions', route => {
    expect(route.request().postDataJSON().reasoning_effort).toBe('xhigh');
    const first = ++requests === 1;
    return route.fulfill({ json: { choices: [{ message: { content: first ? 'Первая ' : 'глава.' }, finish_reason: first ? 'length' : 'stop' }] } });
  });
  await page.getByRole('textbox', { name: 'Сообщение', exact: true }).fill('Составь документ');
  await page.getByRole('button', { name: 'Отправить сообщение' }).click();
  await expect(page.locator('.message-assistant .markdown')).toHaveText('Первая глава.');
  await expect(page.getByRole('button', { name: 'Повторить ответ' })).toBeEnabled();
  expect(requests).toBe(2);
});

test('streaming, context, persistence, editing, retry, Markdown and copy', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const requests: { messages: { role: string; content: string }[] }[] = [];
  await page.route('https://api.example.test/v1/chat/completions', async route => {
    requests.push(route.request().postDataJSON());
    expect(route.request().headers().authorization).toBe('Bearer test-key');
    await route.fulfill({ contentType: 'text/event-stream', body: `data: ${JSON.stringify({ choices: [{ delta: { content: 'Привет! **Ответ**\n\n```js\nconst answer = 42;\n```' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n` });
  });
  await configure(page);
  await page.getByRole('textbox', { name: 'Сообщение', exact: true }).fill('Первый вопрос');
  await page.getByRole('button', { name: 'Отправить сообщение' }).click();
  await expect(page.locator('.message-assistant strong')).toHaveText('Ответ');
  await page.getByRole('button', { name: 'Копировать код' }).click();
  expect((await page.evaluate(() => navigator.clipboard.readText())).replace(/\r\n/g, '\n')).toBe('const answer = 42;\n');
  await page.getByRole('textbox', { name: 'Сообщение', exact: true }).fill('Второй вопрос');
  await page.getByRole('button', { name: 'Отправить сообщение' }).click();
  await expect(page.locator('.message-assistant')).toHaveCount(2);
  await expect(page.getByRole('button', { name: 'Повторить ответ' })).toBeEnabled();
  expect(requests[1].messages.filter(message => message.role !== 'system').map(message => message.role)).toEqual(['user', 'assistant', 'user']);
  await page.getByRole('button', { name: 'Редактировать сообщение' }).first().click();
  await page.getByRole('textbox', { name: 'Сообщение', exact: true }).fill('Изменённый вопрос');
  await page.getByRole('button', { name: 'Отправить сообщение' }).click();
  await expect(page.getByRole('button', { name: 'Повторить ответ' })).toBeEnabled();
  expect(requests[2].messages.filter(message => message.role !== 'system')).toEqual([{ role: 'user', content: 'Изменённый вопрос' }]);
  await expect(page.locator('.message-user')).toHaveCount(1);
  await page.getByRole('button', { name: 'Повторить ответ' }).click();
  await expect(page.getByRole('button', { name: 'Повторить ответ' })).toBeEnabled();
  expect(requests).toHaveLength(4);
  await expect.poll(() => page.evaluate(() => localStorage.getItem('neuroset.web.v1.chats'))).toContain('Изменённый вопрос');
  await page.reload();
  await expect(page.locator('.user-bubble')).toHaveText('Изменённый вопрос');
  expect(await page.evaluate(() => localStorage.getItem('neuroset.web.v1.settings'))).not.toContain('test-key');
  await page.getByRole('button', { name: 'Скачать чат' }).click();
});

test('shows API activity and reasoning after a wait beyond the old timeout', async ({ page }) => {
  await page.clock.install();
  await page.addInitScript(() => {
    const fetchOriginal = window.fetch.bind(window);
    const timeoutOriginal = AbortSignal.timeout.bind(AbortSignal);
    AbortSignal.timeout = milliseconds => {
      if (milliseconds === 600_000) throw new Error('Unexpected ten-minute request deadline');
      return timeoutOriginal(milliseconds);
    };
    window.fetch = async (input, init) => {
      if (input !== 'https://api.example.test/v1/chat/completions') return fetchOriginal(input, init);
      const stream = new TransformStream<Uint8Array>();
      const writer = stream.writable.getWriter();
      return new Promise<Response>(resolve => {
        Object.assign(window, {
          replyWith: async (event?: string) => {
            if (event === undefined) resolve(new Response(stream.readable, { headers: { 'Content-Type': 'text/event-stream' } }));
            else {
              await writer.write(new TextEncoder().encode(event));
              if (event.includes('[DONE]')) await writer.close();
            }
          },
        });
      });
    };
  });
  const replyWith = (event?: string) => page.evaluate(event =>
    (window as Window & { replyWith: (event?: string) => Promise<void> }).replyWith(event), event);
  await configure(page, true);
  await page.getByRole('textbox', { name: 'Сообщение', exact: true }).fill('Изучи документ');
  await page.getByRole('button', { name: 'Отправить сообщение' }).click();
  await expect(page.getByRole('status')).toContainText('Ожидание первого токена от API');
  await page.clock.fastForward(660_000);
  await expect(page.locator('.thinking-elapsed')).toContainText(/Прошло 11:[0-5][0-9]/);
  await expect(page.getByRole('button', { name: 'Остановить ответ' })).toBeEnabled();

  await replyWith();
  await expect(page.getByRole('status')).toContainText('API открыл ответ');
  await expect(page.getByRole('status')).toContainText('Ожидание первого токена от API');
  await replyWith('data: {"choices":[{"delta":{"reasoning_content":"Читаю ","reasoning":"дубликат"}}]}\n\ndata: {"choices":[{"delta":{"reasoning":"документ."}}]}\n\n');
  await expect(page.getByRole('status')).toContainText('Получены фрагменты размышлений');
  await page.getByText('Размышления от API', { exact: true }).click();
  await expect(page.locator('.reasoning > div')).toHaveText('Читаю документ.');
  await expect(page.locator('.markdown')).toBeEmpty();
  await page.clock.fastForward(45_000);
  await expect(page.locator('.thinking-elapsed')).toContainText(/С последнего сигнала 0:4[4-9]/);
  await replyWith(': heartbeat\n\n');
  await expect(page.locator('.thinking-elapsed')).toContainText('С последнего сигнала 0:00');
  await expect(page.getByRole('status')).toContainText('Получены фрагменты размышлений');

  await replyWith('data: {"choices":[{"delta":{"content":"Документ обработан."}}]}\n\n');
  await expect(page.getByRole('status')).toContainText('Получены фрагменты ответа');
  await expect(page.locator('.markdown')).toHaveText('Документ обработан.');
  await replyWith('data: [DONE]\n\n');
  await expect(page.getByRole('button', { name: 'Повторить ответ' })).toBeEnabled();
  await expect(page.locator('.response-diagnostics')).toContainText('До первого токена');
  await page.reload();
  await page.getByText('Размышления от API', { exact: true }).click();
  await expect(page.locator('.reasoning > div')).toHaveText('Читаю документ.');
});

test('automatically replaces a partial stream and keeps diagnostics hidden by default', async ({ page }) => {
  let attempts = 0;
  await page.route('https://api.example.test/v1/chat/completions', route => {
    const first = ++attempts === 1;
    const event = { choices: [{ delta: { content: first ? 'Незавершённый ответ' : 'Готовый ответ', reasoning: 'Размышления' } }] };
    return route.fulfill({ contentType: 'text/event-stream', body: `data: ${JSON.stringify(event)}\n\n${first ? '' : 'data: [DONE]\n\n'}` });
  });
  await configure(page);
  await page.getByRole('textbox', { name: 'Сообщение', exact: true }).fill('Тест потока');
  await page.getByRole('button', { name: 'Отправить сообщение' }).click();
  await expect(page.locator('.message-assistant .markdown')).toHaveText('Готовый ответ');
  expect(attempts).toBe(2);
  await expect(page.locator('.message-assistant')).toHaveCount(1);
  await expect(page.locator('.thinking, .reasoning, .response-diagnostics, .message-error')).toHaveCount(0);
});

test('errors are recoverable, cancellation releases composer, and unsafe HTML is inert', async ({ page }) => {
  let mode = 'error';
  let failedRequests = 0;
  await page.route('https://api.example.test/v1/chat/completions', async route => {
    if (mode === 'error') {
      failedRequests++;
      await route.fulfill({ status: 401, headers: { 'x-request-id': 'req-test' }, json: { error: { message: 'Неверный ключ', code: 'invalid_api_key' } } });
    }
    else if (mode === 'slow') await new Promise<void>(resolve => {
      route.request().response().catch(() => {}).finally(() => resolve());
      setTimeout(() => { route.abort().catch(() => {}); resolve(); }, 3000);
    });
    else await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ choices: [{ message: { content: '<script>window.hacked=true</script>\n\n[опасно](javascript:alert(1))\n\nГотово' } }] }) });
  });
  await configure(page);
  await page.getByRole('textbox', { name: 'Сообщение', exact: true }).fill('Тест');
  await page.getByRole('button', { name: 'Отправить сообщение' }).click();
  await expect(page.getByRole('alert')).toHaveText('Не удалось получить ответ.', { timeout: 15_000 });
  expect(failedRequests).toBe(6);
  await expect(page.locator('.response-diagnostics')).toHaveCount(0);
  await page.getByRole('button', { name: 'Настройки', exact: true }).click();
  const debugSwitch = page.getByRole('switch', { name: 'Режим отладки' });
  await expect(debugSwitch).not.toBeChecked();
  await debugSwitch.check();
  await page.getByRole('button', { name: 'Сохранить настройки' }).click();
  await expect(page.getByRole('alert')).toContainText('HTTP 401: Неверный ключ');
  await expect(page.getByRole('alert')).toContainText('invalid_api_key');
  await expect(page.getByText('Ошибки перед повтором (5)')).toBeVisible();
  mode = 'slow';
  await page.getByRole('button', { name: 'Повторить ответ' }).click();
  await page.getByRole('button', { name: 'Остановить ответ' }).click();
  await expect(page.getByText('Генерация остановлена')).toBeVisible();
  mode = 'ok';
  await page.getByRole('button', { name: 'Повторить ответ' }).click();
  await expect(page.locator('.markdown')).toContainText('Готово');
  expect(await page.evaluate(() => 'hacked' in window)).toBe(false);
  await expect(page.locator('.markdown a[href^="javascript:"]')).toHaveCount(0);
});

test('mobile navigation, model discovery, themes and deleting chats', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route('https://api.example.test/v1/models', route => route.fulfill({ json: { data: [{ id: 'test-model' }] } }));
  await configure(page);
  await expect(page.getByRole('heading', { name: 'С чего начнём?' })).toBeVisible();
  await page.getByRole('button', { name: 'Открыть меню' }).click();
  await page.getByRole('button', { name: 'Настройки', exact: true }).click();
  await page.getByRole('button', { name: 'Загрузить', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('Доступно моделей: 2');
  await page.getByLabel('Оформление').selectOption('light');
  await page.getByRole('button', { name: 'Сохранить настройки' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await page.getByRole('button', { name: 'Удалить: Новый чат' }).click();
  await page.getByRole('button', { name: 'Удалить', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'С чего начнём?' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('production assets load under a GitHub Pages repository path', async ({ page }) => {
  await page.goto('/neuroset/');
  await expect(page.getByRole('heading', { name: 'С чего начнём?' })).toBeVisible();
});

const attachmentPng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
const imageFile = (name: string) => ({ name, mimeType: 'image/png', buffer: Buffer.from(attachmentPng, 'base64') });

async function storedImageCount(page: Page) {
  return page.evaluate(() => new Promise<number>((resolve, reject) => {
    const request = indexedDB.open('neuroset.web.assets', 1);
    request.onsuccess = () => {
      const database = request.result;
      const count = database.transaction('images').objectStore('images').count();
      count.onsuccess = () => { resolve(count.result); database.close(); };
      count.onerror = () => { reject(count.error); database.close(); };
    };
    request.onerror = () => reject(request.error);
  }));
}

test('image attachments persist, reach the API without text, survive retry and editing, and are cleaned up', async ({ page }) => {
  const requests: { messages: { role: string; content: unknown }[] }[] = [];
  await page.route('https://api.example.test/v1/chat/completions', async route => {
    requests.push(route.request().postDataJSON());
    await route.fulfill({ json: { choices: [{ message: { content: 'Вижу изображение.' } }] } });
  });
  await configure(page);
  const picker = page.getByLabel('Загрузить файлы');
  const fileChooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Прикрепить файлы', exact: true }).click();
  await (await fileChooser).setFiles([imageFile('photo.png'), imageFile('remove.png')]);
  await expect(page.locator('.composer .attachments img')).toHaveCount(2);
  await page.getByRole('button', { name: 'Убрать remove.png' }).click();
  await expect.poll(() => storedImageCount(page)).toBe(1);
  await expect.poll(() => page.evaluate(() => localStorage.getItem('neuroset.web.v1.chats'))).toContain('photo.png');
  await page.reload();
  await expect(page.locator('.composer img[alt="photo.png"]')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Отправить сообщение' })).toBeEnabled();
  await page.getByRole('button', { name: 'Отправить сообщение' }).click();
  await expect(page.locator('.message-assistant')).toContainText('Вижу изображение.');
  const imageContent = [{ type: 'image_url', image_url: { url: `data:image/png;base64,${attachmentPng}` } }];
  expect(requests[0].messages.find(message => message.role === 'user')?.content).toEqual(imageContent);
  await expect(page.locator('.message-user img')).toHaveJSProperty('naturalWidth', 1);
  await page.getByRole('button', { name: 'Повторить ответ' }).click();
  await expect(page.getByRole('button', { name: 'Повторить ответ' })).toBeEnabled();
  expect(requests[1].messages.find(message => message.role === 'user')?.content).toEqual(imageContent);
  await page.getByRole('textbox', { name: 'Сообщение', exact: true }).fill('Что было на картинке?');
  await page.getByRole('button', { name: 'Отправить сообщение' }).click();
  await expect(page.getByRole('button', { name: 'Повторить ответ' })).toBeEnabled();
  expect(requests[2].messages.find(message => message.role === 'user')?.content).toEqual(imageContent);
  await expect.poll(() => page.evaluate(() => localStorage.getItem('neuroset.web.v1.chats'))).toContain('Что было на картинке?');
  expect(await page.evaluate(() => localStorage.getItem('neuroset.web.v1.chats'))).not.toContain('data:image');
  await page.reload();
  await expect(page.locator('.message-user img')).toHaveJSProperty('naturalWidth', 1);
  await page.getByRole('button', { name: 'Редактировать сообщение' }).first().click();
  await expect(page.locator('.composer img')).toHaveCount(1);
  await page.getByRole('textbox', { name: 'Сообщение', exact: true }).fill('Опиши картинку');
  await page.getByRole('button', { name: 'Отправить сообщение' }).click();
  await expect(page.getByRole('button', { name: 'Повторить ответ' })).toBeEnabled();
  expect(requests[3].messages.find(message => message.role === 'user')?.content).toEqual([{ type: 'text', text: 'Опиши картинку' }, ...imageContent]);
  await expect.poll(() => storedImageCount(page)).toBe(1);
  await page.getByRole('button', { name: 'Редактировать сообщение' }).first().click();
  await page.getByRole('button', { name: 'Убрать photo.png' }).click();
  // Removing an attachment from the edit draft must preserve the original until sending.
  await expect.poll(() => storedImageCount(page)).toBe(1);
  await page.getByRole('button', { name: 'Отправить сообщение' }).click();
  await expect(page.getByRole('button', { name: 'Повторить ответ' })).toBeEnabled();
  expect(requests[4].messages.find(message => message.role === 'user')?.content).toBe('Опиши картинку');
  await expect.poll(() => storedImageCount(page)).toBe(0);
  await picker.setInputFiles(imageFile('draft.png'));
  await expect(page.locator('.composer img')).toHaveCount(1);
  await page.locator('.chat-row').first().hover();
  await page.getByRole('button', { name: /^Удалить: / }).first().click();
  await page.getByRole('button', { name: 'Удалить', exact: true }).click();
  await expect.poll(() => storedImageCount(page)).toBe(0);
});

test('paste and drop attach images, drafts stay in their chat, and mobile controls fit', async ({ page }) => {
  await configure(page);
  await page.evaluate(encoded => {
    const data = new DataTransfer();
    data.items.add(new File([Uint8Array.from(atob(encoded), char => char.charCodeAt(0))], 'pasted.png', { type: 'image/png' }));
    document.querySelector('textarea#message-input')!.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  }, attachmentPng);
  await expect(page.locator('.composer img[alt="pasted.png"]')).toBeVisible();
  await page.evaluate(encoded => {
    const data = new DataTransfer();
    data.items.add(new File([Uint8Array.from(atob(encoded), char => char.charCodeAt(0))], 'dropped.png', { type: 'image/png' }));
    const panel = document.querySelector('.main-panel')!;
    panel.dispatchEvent(new DragEvent('dragenter', { dataTransfer: data, bubbles: true, cancelable: true }));
    panel.dispatchEvent(new DragEvent('drop', { dataTransfer: data, bubbles: true, cancelable: true }));
  }, attachmentPng);
  await expect(page.locator('.composer .attachments img')).toHaveCount(2);
  await expect(page.locator('.image-drop-hint')).toHaveCount(0);
  await page.getByRole('button', { name: 'Новый чат', exact: true }).first().click();
  await expect(page.locator('.composer .attachments img')).toHaveCount(0);
  await expect(page.locator('.chat-select')).toHaveCount(2);
  await page.locator('.chat-select').last().click();
  await expect(page.locator('.composer .attachments img')).toHaveCount(2);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: 'Скрыть боковую панель' }).click();
  await expect(page.getByRole('button', { name: 'Прикрепить файлы', exact: true })).toBeInViewport();
  await expect(page.getByRole('button', { name: 'Отправить сообщение' })).toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

const pdfPrompt = { type: 'text', text: 'Прочитай вложения и кратко опиши их содержимое.' };

test('files of any type keep their names and bytes across reload and automatic retry', async ({ page }) => {
  await configure(page);
  const files = [
    { name: 'заметки.txt', mimeType: 'text/plain', buffer: Buffer.from('Пример текста') },
    { name: 'report.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.7') },
    { name: 'archive.zip', mimeType: 'application/zip', buffer: Buffer.from('504b0506' + '00'.repeat(18), 'hex') },
    { name: 'unknown', mimeType: 'application/octet-stream', buffer: Buffer.from([0, 255, 1]) },
    { name: 'empty.txt', mimeType: 'text/plain', buffer: Buffer.alloc(0) },
    { name: 'drawing.svg', mimeType: 'image/svg+xml', buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>') },
  ];
  const picker = page.getByLabel('Загрузить файлы');
  expect(await picker.getAttribute('accept')).toBeNull();
  await picker.setInputFiles(files);
  await expect(page.locator('.composer a[download]')).toHaveCount(files.length);
  await page.reload();
  await expect(page.locator('.composer a[download]')).toHaveCount(files.length);
  let attempts = 0;
  await page.route('https://api.example.test/v1/chat/completions', route => {
    const user = route.request().postDataJSON().messages.find((message: { role: string }) => message.role === 'user');
    expect(user.content).toEqual([pdfPrompt, ...files.map(file => ({
      type: 'file', file: { filename: file.name, file_data: `data:${file.mimeType};base64,${file.buffer.toString('base64')}` },
    }))]);
    if (++attempts === 1) return route.fulfill({ status: 415, json: { error: { message: 'Unsupported archive format' } } });
    return route.fulfill({ json: { choices: [{ message: { content: 'Не могу открыть archive.zip.' }, finish_reason: 'stop' }] } });
  });
  await page.getByRole('button', { name: 'Отправить сообщение' }).click();
  await expect(page.locator('.message-assistant')).toContainText('Не могу открыть archive.zip.');
  expect(attempts).toBe(2);
  await page.reload();
  await expect(page.locator('.message-user a[download]')).toHaveCount(files.length);
  await expect(page.locator('.message-assistant')).toContainText('Не могу открыть archive.zip.');
});

function pdfWithObjects(objects: string[], padding = ''): Buffer {
  let document = '%PDF-1.4\n' + padding;
  const offsets = objects.map((object, index) => {
    const offset = document.length;
    document += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return `${String(offset).padStart(10, '0')} 00000 n \n`;
  });
  const size = objects.length + 1;
  return Buffer.from(`${document}xref\n0 ${size}\n0000000000 65535 f \n${offsets.join('')}trailer\n<< /Size ${size} /Root 1 0 R >>\nstartxref\n${document.length}\n%%EOF`);
}

function pdfStream(contents: string, attributes = ''): string {
  return `<< /Length ${contents.length} ${attributes} >>\nstream\n${contents}endstream`;
}

const textPdf = pdfWithObjects([
  '<< /Type /Catalog /Pages 2 0 R >>',
  '<< /Type /Pages /Count 1 /Kids [3 0 R] >>',
  '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
  '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  pdfStream('BT /F1 12 Tf 10 100 Td (The document total is 42.) Tj ET\n'),
]);

function largePdf(pageCount: number): Buffer {
  return pdfWithObjects([
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Count ${pageCount} /Kids [${Array.from({ length: pageCount }, (_, index) => `${index + 4} 0 R`).join(' ')}] >>`,
    pdfStream('0 0 1 rg 25 25 50 50 re f\n'),
    ...Array.from({ length: pageCount }, () => '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Resources << >> /Contents 3 0 R >>'),
  ], ('%' + ' '.repeat(1022) + '\n').repeat(8192));
}

test('large PDFs send every page in separate requests before answering', async ({ page }) => {
  await configure(page, true);
  const pageCount = 17;
  const processed: number[] = [];
  let batches = 0;
  await page.route('https://api.example.test/v1/chat/completions', async route => {
    const payload = route.request().postDataJSON();
    const content = payload.messages.find((message: { role: string }) => message.role === 'user').content as Array<{ type: string; text?: string }>;
    const images = content.filter(part => part.type === 'image_url');
    const respond = (text: string) => route.fulfill({ json: { choices: [{ message: { content: text }, finish_reason: 'stop' }] } });
    if (images.length) {
      expect(payload.stream).toBe(false);
      expect(images.length).toBeLessThanOrEqual(8);
      const numbers = content.flatMap(part => /^PDF page (\d+) of 17$/.exec(part.text ?? '')?.slice(1).map(Number) ?? []);
      expect(numbers).toHaveLength(images.length);
      processed.push(...numbers);
      batches++;
      return respond(`Found evidence on page ${numbers.at(-1)}.`);
    }
    expect(content.every(part => part.type === 'text')).toBe(true);
    expect(content.map(part => part.text).join('\n')).toContain('Found evidence on page 17.');
    expect(processed.sort((a, b) => a - b)).toEqual(Array.from({ length: pageCount }, (_, index) => index + 1));
    expect(batches).toBe(3);
    return respond('В документе 17 страниц.');
  });
  await page.getByLabel('Загрузить файлы').setInputFiles({ name: 'book.pdf', mimeType: 'application/pdf', buffer: largePdf(pageCount) });
  await expect(page.locator('.composer a[download="book.pdf"]')).toHaveCount(1);
  await page.getByRole('button', { name: 'Отправить сообщение' }).click();
  await expect(page.locator('.message-assistant .markdown')).toHaveText('В документе 17 страниц.', { timeout: 20_000 });
  await expect(page.locator('.message-user a[download="book.pdf"]')).toHaveCount(1);
});

test('a stalled PDF batch has a 30 second deadline and is only split once', async ({ page }) => {
  await page.clock.install();
  await page.addInitScript(() => {
    const nativeTimeout = AbortSignal.timeout;
    AbortSignal.timeout = milliseconds => {
      if (milliseconds !== 30_000) return nativeTimeout(milliseconds);
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException('Timed out', 'TimeoutError')), milliseconds);
      return controller.signal;
    };
    const nativeFetch = window.fetch;
    window.fetch = (input, options) => {
      if (input !== 'https://api.example.test/v1/chat/completions') return nativeFetch(input, options);
      return new Promise((_, reject) => {
        const signal = options?.signal;
        if (signal?.aborted) reject(signal.reason);
        else signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    };
  });
  await configure(page, true);
  await page.getByLabel('Загрузить файлы').setInputFiles({ name: 'book.pdf', mimeType: 'application/pdf', buffer: largePdf(8) });
  await page.getByRole('button', { name: 'Отправить сообщение' }).click();
  await expect(page.locator('.thinking')).toContainText('изображений 8');
  await page.clock.fastForward(30_000);
  await expect(page.locator('.thinking')).toContainText('изображений 4');
  await page.clock.fastForward(30_000);
  await expect(page.locator('.message-error')).toContainText('страницы 1–4. API не ответил за 30 секунд.');
  await expect(page.getByText('Отправленные запросы (2)')).toBeVisible();
});

for (const failure of ['network error', 'HTTP 413', 'quota pre-consumption', 'empty SSE'] as const) {
  test(`retries a PDF with page images after ${failure}`, async ({ page }) => {
    await configure(page, true);
    await page.getByLabel('Загрузить файлы').setInputFiles({
      name: 'report.pdf', mimeType: 'application/pdf', buffer: textPdf,
    });
    await expect(page.locator('.composer a[download="report.pdf"]')).toBeVisible();
    await page.reload();

    let attempts = 0;
    await page.route('https://api.example.test/v1/chat/completions', route => {
      const payload = route.request().postDataJSON();
      const user = payload.messages.find((message: { role: string }) => message.role === 'user');
      if (++attempts === 1) {
        expect(user.content).toEqual([pdfPrompt, {
          type: 'file', file: { filename: 'report.pdf', file_data: `data:application/pdf;base64,${textPdf.toString('base64')}` },
        }]);
        if (failure === 'network error') return route.abort('connectionreset');
        if (failure === 'quota pre-consumption') {
          return route.fulfill({ status: 403, json: { error: { message: 'Not enough quota to pre-consume for this request' } } });
        }
        if (failure === 'empty SSE') {
          expect(payload.stream).toBe(true);
          return route.fulfill({ contentType: 'text/event-stream', body: 'data: {"choices":[{"delta":{"role":"assistant"},"finish_reason":"stop"}]}\n\n' });
        }
        return route.fulfill({ status: 413, body: 'Payload Too Large' });
      }
      if (attempts === 2) {
        if (failure === 'empty SSE') expect(payload.stream).toBe(false);
        expect(user.content).toEqual([
          pdfPrompt,
          { type: 'text', text: 'PDF «report.pdf», страница 1 из 1' },
          { type: 'image_url', image_url: { url: expect.stringMatching(/^data:image\/jpeg;base64,/) } },
        ]);
        if (failure === 'HTTP 413') {
          return route.fulfill({ status: 400, json: { error: { message: 'This model does not support image_url' } } });
        }
      } else {
        expect(user.content).toEqual([pdfPrompt, { type: 'text', text: 'Текст PDF «report.pdf». Изображения страниц недоступны.\n\nСтраница 1\nThe document total is 42.' }]);
      }
      return route.fulfill({ json: { choices: [{ message: { content: 'Итого 42.' }, finish_reason: 'stop' }] } });
    });
    await page.getByRole('button', { name: 'Отправить сообщение' }).click();
    await expect(page.locator('.message-assistant .markdown')).toHaveText('Итого 42.');
    await expect(page.locator('.message-user a[download="report.pdf"]')).toBeVisible();
    const expectedAttempts = failure === 'HTTP 413' ? 3 : 2;
    await expect(page.getByText(`Ошибки перед повтором (${expectedAttempts - 1})`)).toBeVisible();
    expect(attempts).toBe(expectedAttempts);
  });
}

test('stops waiting on a PDF stream with only heartbeats and retries with images', async ({ page }) => {
  await page.clock.install();
  await page.addInitScript(() => {
    const originalFetch = window.fetch.bind(window);
    let intercepted = false;
    window.fetch = async (input, init) => {
      if (intercepted || input !== 'https://api.example.test/v1/chat/completions') return originalFetch(input, init);
      intercepted = true;
      const stream = new ReadableStream<Uint8Array>({ start(controller) {
        const heartbeat = () => controller.enqueue(new TextEncoder().encode(': heartbeat\n\n'));
        heartbeat();
        const interval = setInterval(heartbeat, 5_000);
        init?.signal?.addEventListener('abort', () => {
          clearInterval(interval);
          controller.error(init.signal?.reason);
        }, { once: true });
      } });
      return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } });
    };
  });
  await configure(page, true);
  await page.getByLabel('Загрузить файлы').setInputFiles({ name: 'report.pdf', mimeType: 'application/pdf', buffer: textPdf });
  await expect(page.locator('.composer a[download="report.pdf"]')).toBeVisible();
  await page.route('https://api.example.test/v1/chat/completions', route => {
    const payload = route.request().postDataJSON();
    expect(payload.stream).toBe(false);
    expect(payload.messages.find((message: { role: string }) => message.role === 'user').content).toEqual([
      pdfPrompt,
      { type: 'text', text: 'PDF «report.pdf», страница 1 из 1' },
      { type: 'image_url', image_url: { url: expect.stringMatching(/^data:image\/jpeg;base64,/) } },
    ]);
    return route.fulfill({ json: { choices: [{ message: { content: 'Итого 42.' }, finish_reason: 'stop' }] } });
  });
  await page.getByRole('button', { name: 'Отправить сообщение' }).click();
  await expect(page.getByRole('status')).toContainText('Получены данные от API');
  await expect(page.locator('.thinking')).toContainText('файлов 1 · изображений 0 · stream=true');
  await page.clock.fastForward(61_000);
  await expect(page.locator('.message-assistant .markdown')).toHaveText('Итого 42.');
  await page.getByText('Ошибки перед повтором (1)').click();
  await expect(page.locator('.response-diagnostics')).toContainText('за 60 секунд');
  await page.getByText('Отправленные запросы (2)').click();
  await expect(page.locator('.response-diagnostics')).toContainText('файлов 0 · изображений 1 · stream=false');
});

test('normalizes the MIME type and renders scan and outline pages without a text layer', async ({ page }) => {
  await configure(page);
  const decoder = await page.request.get('./pdfjs/wasm/jbig2.wasm');
  expect(decoder.headers()['content-type']).toBe('application/wasm');
  const original = pdfWithObjects([
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count 2 /Kids [3 0 R 6 0 R] >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /XObject << /Scan 4 0 R >> >> /Contents 5 0 R >>',
    pdfStream('DC0808>\n', '/Type /XObject /Subtype /Image /Width 1 /Height 1 /BitsPerComponent 8 /ColorSpace /DeviceRGB /Filter /ASCIIHexDecode'),
    pdfStream('q 100 0 0 100 50 50 cm /Scan Do Q\n'),
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << >> /Contents 7 0 R >>',
    pdfStream('0 0 1 rg 50 50 100 100 re f\n'),
  ]);
  const urls: string[] = [];
  let attempts = 0;
  await page.route('https://api.example.test/v1/chat/completions', route => {
    const user = route.request().postDataJSON().messages.find((message: { role: string }) => message.role === 'user');
    if (++attempts === 1) {
      expect(user.content).toEqual([pdfPrompt, {
        type: 'file', file: { filename: 'scan.pdf', file_data: `data:application/pdf;base64,${original.toString('base64')}` },
      }]);
      return route.fulfill({ status: 415, json: { error: { message: 'PDF files are not supported' } } });
    }
    expect(user.content).toEqual([
      pdfPrompt,
      { type: 'text', text: 'PDF «scan.pdf», страница 1 из 2' },
      { type: 'image_url', image_url: { url: expect.stringMatching(/^data:image\/jpeg;base64,/) } },
      { type: 'text', text: 'PDF «scan.pdf», страница 2 из 2' },
      { type: 'image_url', image_url: { url: expect.stringMatching(/^data:image\/jpeg;base64,/) } },
    ]);
    urls.push(user.content[2].image_url.url, user.content[4].image_url.url);
    return route.fulfill({ json: { choices: [{ message: { content: 'В документе две страницы.' }, finish_reason: 'stop' }] } });
  });
  await page.getByLabel('Загрузить файлы').setInputFiles({ name: 'scan.pdf', mimeType: 'application/octet-stream', buffer: original });
  await expect(page.locator('.composer a[download="scan.pdf"]')).toBeVisible();
  await page.getByRole('button', { name: 'Отправить сообщение' }).click();
  await expect(page.locator('.message-assistant .markdown')).toHaveText('В документе две страницы.');
  const pixels = await page.evaluate(async images => Promise.all(images.map(async url => {
    const image = new Image();
    image.src = url;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = image.width;
    canvas.height = image.height;
    const context = canvas.getContext('2d')!;
    context.drawImage(image, 0, 0);
    return [...context.getImageData(canvas.width / 2, canvas.height / 2, 1, 1).data];
  })), urls);
  expect(pixels[0][0]).toBeGreaterThan(200);
  expect(pixels[0][2]).toBeLessThan(30);
  expect(pixels[1][0]).toBeLessThan(30);
  expect(pixels[1][2]).toBeGreaterThan(200);
  expect(attempts).toBe(2);
});

test('large image batches survive reload and surface the provider rejection', async ({ page }) => {
  await configure(page, true);
  const files = [1, 2, 3, 4, 5].map(index => imageFile(`${index}.png`));
  for (const file of files.slice(0, 2)) file.buffer = Buffer.concat([file.buffer, Buffer.alloc(10 * 1024 * 1024)]);
  await page.getByLabel('Загрузить файлы').setInputFiles(files);
  await expect(page.locator('.composer .attachments img')).toHaveCount(5);
  await page.reload();
  await expect(page.locator('.composer .attachments img')).toHaveCount(5);
  const reason = 'Image batch exceeds the model input limit.';
  await page.route('https://api.example.test/v1/chat/completions', route => {
    const content = route.request().postDataJSON().messages.find((message: { role: string }) => message.role === 'user').content;
    expect(content.map((part: { image_url: { url: string } }) => part.image_url.url.length))
      .toEqual(files.map(file => 'data:image/png;base64,'.length + 4 * Math.ceil(file.buffer.length / 3)));
    return route.fulfill({ status: 413, contentType: 'text/plain', body: reason });
  });
  await page.getByRole('button', { name: 'Отправить сообщение' }).click();
  await expect(page.getByRole('alert')).toContainText(`HTTP 413: ${reason}`, { timeout: 25_000 });
  await page.reload();
  await expect(page.locator('.message-user img')).toHaveCount(5);
  await expect(page.locator('.message-assistant')).toContainText(reason);
});
