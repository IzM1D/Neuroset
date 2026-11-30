import { codeCliBaseUrl, codeCliLocalProxy, useLocalCodeCli } from './codeCli';
import type { ApiMessage, CompletionRequestInfo, Message, Settings, ToolCall, ToolDefinition } from './types';

export function endpoint(baseUrl: string, resource = 'chat/completions'): string {
  let url: URL;
  try { url = new URL(baseUrl.trim()); } catch { throw new Error('Введите полный адрес API, например https://api.openai.com/v1.'); }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('Адрес API должен начинаться с https:// или http:// и не содержать логин и пароль.');
  }
  const path = url.pathname.replace(/\/+$/, '').replace(/\/chat\/completions$/, '');
  url.hash = '';
  if (useLocalCodeCli && !url.search && url.origin + path === codeCliBaseUrl) return `${codeCliLocalProxy}/${resource}`;
  url.pathname = `${path}/${resource}`;
  return url.toString();
}

export function headers(apiKey: string): Record<string, string> {
  return { 'Content-Type': 'application/json', ...(apiKey.trim() ? { Authorization: `Bearer ${apiKey.trim()}` } : {}) };
}

const rateLimitMessage = 'Провайдер API ограничил запросы к модели. Подождите и повторите запрос.';

function isRateLimit(value: unknown): boolean {
  return typeof value === 'string' && /\brate_limit_exceeded\b/i.test(value);
}

function providerError(data: unknown): string | undefined {
  if (!data || typeof data !== 'object' || !('error' in data) || !data.error) return;
  const error = data.error;
  if (typeof error === 'string') return isRateLimit(error) ? rateLimitMessage : error;
  if (typeof error === 'object') {
    if (['code', 'type', 'message'].some(key => isRateLimit((error as Record<string, unknown>)[key]))) return rateLimitMessage;
    if ('message' in error && typeof error.message === 'string') return error.message;
  }
  return 'API вернул ошибку.';
}

export class ProviderRequestError extends Error {
  constructor(readonly status: number, message: string, readonly detail: string) { super(message); }
}

function responseDetail(response: Response, body: string): string {
  const requestId = response.headers.get('x-request-id') || response.headers.get('request-id');
  return [`HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''}`, requestId && `ID запроса: ${requestId}`, body]
    .filter(Boolean).join('\n');
}

export async function checkResponse(response: Response) {
  if (response.ok) return;
  const text = (await response.text()).trim();
  let detail = text;
  try {
    const data = JSON.parse(text);
    detail = [data?.error?.message, data?.error, data?.message, data?.detail, data]
      .find(value => typeof value === 'string' && value.trim()) ?? text;
  } catch { /* Providers can return a plain-text error body. */ }
  const hints: Record<number, string> = {
    401: 'Проверьте API-ключ в настройках.', 403: 'Нет доступа к API или выбранной модели.',
    404: 'Проверьте адрес API и название модели.', 429: rateLimitMessage,
  };
  throw new ProviderRequestError(response.status,
    `HTTP ${response.status}: ${detail || hints[response.status] || response.statusText || 'Сервер не смог обработать запрос.'}`,
    responseDetail(response, text));
}

export async function discoverModels(settings: Settings, signal: AbortSignal): Promise<string[]> {
  const response = await fetch(endpoint(settings.baseUrl, 'models'), { headers: headers(settings.apiKey), signal });
  await checkResponse(response);
  const data = await response.json();
  const error = providerError(data);
  if (error) throw new Error(error);
  if (!Array.isArray(data.data)) throw new Error('API не вернул список моделей. Введите название вручную.');
  return [...new Set<string>(data.data.map((model: { id?: unknown }) => model?.id).filter((id: unknown) => typeof id === 'string'))].sort();
}

// Decode lines incrementally: network chunks can split both UTF-8 characters and SSE frames.
export async function* sseData(body: ReadableStream<Uint8Array>, onData?: () => void): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let data: string[] = [];
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (value?.length) onData?.();
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
      let match: RegExpExecArray | null;
      while ((match = /\r\n|\r|\n/.exec(buffer))) {
        if (!done && match[0] === '\r' && match.index === buffer.length - 1) break;
        const line = buffer.slice(0, match.index);
        buffer = buffer.slice(match.index + match[0].length);
        if (!line) {
          if (data.length) yield data.join('\n');
          data = [];
        } else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
      }
      if (done) {
        if (buffer.startsWith('data:')) data.push(buffer.slice(5).replace(/^ /, ''));
        if (data.length) yield data.join('\n');
        break;
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export type CompletionActivity = 'request' | 'headers' | 'data' | 'reasoning' | 'answer' | 'tool-call';

export class EmptyCompletionError extends Error {}

export interface CompletionObservers {
  onActivity?: (activity: CompletionActivity) => void;
  onReasoning?: (text: string, first: boolean) => void;
  onRequest?: (request: CompletionRequestInfo) => void;
}

export async function requestCompletion(settings: Settings, messages: ApiMessage[], signal: AbortSignal, onText: (text: string) => void,
  tools: ToolDefinition[] = [], forceTool?: string, reasoningEffort?: 'xhigh' | 'high', observers?: CompletionObservers) {
  const body = {
    model: settings.model.trim(),
    messages,
    ...(tools.length ? { tools, tool_choice: forceTool ? { type: 'function', function: { name: forceTool } } : 'auto' } : {}),
    stream: settings.stream,
    ...(settings.temperature !== '' ? { temperature: Number(settings.temperature) } : {}),
    ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
    ...(!settings.ultraEffort && settings.maxTokens !== '' ? { max_tokens: Number(settings.maxTokens) } : {}),
  };
  const payload = JSON.stringify(body);
  observers?.onActivity?.('request');
  if (observers?.onRequest) {
    const parts = messages.flatMap(message => Array.isArray(message.content) ? message.content : []);
    observers.onRequest({
      bytes: new Blob([payload]).size, stream: body.stream,
      files: parts.filter(part => part.type === 'file').length,
      images: parts.filter(part => part.type === 'image_url').length,
    });
  }
  const response = await fetch(endpoint(settings.baseUrl), {
    method: 'POST', headers: headers(settings.apiKey), body: payload, signal,
  });
  await checkResponse(response);
  observers?.onActivity?.('headers');
  let receivedText = false;
  let receivedReasoning = false;
  let content = '';
  let finishReason: string | undefined;
  const calls = new Map<number, ToolCall>();
  const acceptCalls = (items: unknown, streaming: boolean) => {
    if (!Array.isArray(items)) return;
    if (items.length) observers?.onActivity?.('tool-call');
    for (const [position, item] of items.entries()) {
      const index = streaming ? item.index : position;
      if (!Number.isInteger(index) || index < 0 || index > 15) throw new Error('API вернул некорректный вызов инструмента.');
      const call = calls.get(index) || { id: '', type: 'function' as const, function: { name: '', arguments: '' } };
      if (typeof item.id === 'string') call.id += item.id;
      if (typeof item.function?.name === 'string') call.function.name += item.function.name;
      if (typeof item.function?.arguments === 'string') call.function.arguments += item.function.arguments;
      if (call.function.arguments.length > 100_000) throw new Error('Слишком большой запрос к инструменту.');
      calls.set(index, call);
    }
  };
  const accept = (text: unknown) => {
    if (typeof text === 'string' && text) {
      receivedText ||= /\S/.test(text);
      content += text;
      if (receivedText) observers?.onActivity?.('answer');
      onText(text);
    }
  };
  const acceptReasoning = (primary: unknown, alternative: unknown) => {
    const text = typeof primary === 'string' && primary ? primary : alternative;
    if (typeof text !== 'string' || !text) return;
    observers?.onReasoning?.(text, !receivedReasoning);
    receivedReasoning = true;
    observers?.onActivity?.('reasoning');
  };
  if (response.headers.get('content-type')?.includes('text/event-stream')) {
    if (!response.body) throw new Error('Браузер не смог прочитать поток ответа.');
    let finished = false;
    for await (const event of sseData(response.body, () => observers?.onActivity?.('data'))) {
      if (event.trim() === '[DONE]') { finished = true; break; }
      let data;
      try { data = JSON.parse(event); } catch (cause) {
        throw new ProviderRequestError(response.status, 'API вернул некорректный поток ответа.', responseDetail(response, `${String(cause)}\n${event}`));
      }
      const error = providerError(data);
      if (error) throw new ProviderRequestError(response.status, error, responseDetail(response, event));
      const choice = data.choices?.[0];
      acceptReasoning(choice?.delta?.reasoning_content, choice?.delta?.reasoning);
      accept(choice?.delta?.content);
      accept(choice?.delta?.refusal);
      acceptCalls(choice?.delta?.tool_calls, true);
      if (choice?.finish_reason != null) { finishReason = choice.finish_reason; finished = true; break; }
    }
    if (!finished && (receivedText || receivedReasoning || calls.size)) throw new Error('Поток ответа прервался. Попробуйте повторить запрос.');
  } else {
    const body = await response.text();
    const data = body.trim() ? JSON.parse(body) : null;
    observers?.onActivity?.('data');
    const error = providerError(data);
    if (error) throw new ProviderRequestError(response.status, error, responseDetail(response, JSON.stringify(data, null, 2)));
    const choice = data?.choices?.[0];
    acceptReasoning(choice?.message?.reasoning_content, choice?.message?.reasoning);
    accept(choice?.message?.content);
    accept(choice?.message?.refusal);
    acceptCalls(choice?.message?.tool_calls, false);
    finishReason = choice?.finish_reason;
  }
  if (!receivedText && !calls.size && receivedReasoning) throw new Error('API завершил генерацию без итогового ответа.');
  if (!receivedText && !calls.size) throw new EmptyCompletionError('API вернул пустой ответ от модели.');
  const toolCalls = [...calls.entries()].sort(([a], [b]) => a - b).map(([, call]) => call);
  if (toolCalls.length && finishReason === 'length') throw new Error('API обрезал вызов инструмента по длине. Действие не выполнено.');
  if (toolCalls.some(call => !call.id || !call.function.name) || new Set(toolCalls.map(call => call.id)).size !== toolCalls.length) {
    throw new Error('API вернул неполный вызов инструмента.');
  }
  return { finishReason, role: 'assistant' as const, content: content || null, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) };
}

export async function completeChat(settings: Settings, messages: Message[], signal: AbortSignal, onText: (text: string) => void) {
  return requestCompletion(settings, [
    ...(settings.systemPrompt.trim() ? [{ role: 'system' as const, content: settings.systemPrompt.trim() }] : []),
    ...messages.filter(message => message.content && !message.error).map(({ role, content }) => ({ role, content })),
  ], signal, onText);
}

export function friendlyError(error: unknown): string {
  if (error instanceof TypeError) return 'Браузер не получил ответ от API. Проверьте адрес, доступность сервера и сеть. Для запроса с сайта также требуется разрешение CORS.';
  return error instanceof Error ? error.message : 'Не удалось выполнить запрос.';
}

export function diagnosticError(error: unknown, settings: Settings): string {
  let message = error instanceof ProviderRequestError ? `${error.message}\n\n${error.detail}` :
    error instanceof Error ? (error.name === 'Error' ? error.message : String(error)) : String(error);
  for (const key of [settings.apiKey.trim(), settings.searchKey.trim()]) {
    if (key) message = message.replaceAll(key, '[скрыто]');
  }
  return message;
}
