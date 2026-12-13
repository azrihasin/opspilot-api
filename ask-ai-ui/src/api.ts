/** Ask AI backend (opspilot-api `src/modules/ask-ai`). Same origin as the dashboard. */

export type AskAiSettings = {
  configured: boolean;
  source: 'settings' | 'env' | null;
  keyHint: string | null;
  model: string;
  updatedAt: string | null;
};

export type AskAiTestResult = { ok: boolean; model?: string; latencyMs?: number; error?: string };

export const CHAT_API = '/v1/ask-ai/chat';

/** Pull a readable message out of a Nest error body (or an AI SDK transport error). */
export function errorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? '');
  try {
    const parsed = JSON.parse(raw) as { message?: string | string[] };
    if (parsed?.message) return Array.isArray(parsed.message) ? parsed.message.join(', ') : parsed.message;
  } catch {
    /* not JSON */
  }
  return raw || 'Something went wrong.';
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`/v1/ask-ai/${path}`, {
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(text || `${res.status} ${res.statusText}`);
  return (text ? JSON.parse(text) : null) as T;
}

export const askAiApi = {
  getSettings: () => request<AskAiSettings>('GET', 'settings'),
  saveSettings: (input: { apiKey?: string; model?: string }) => request<AskAiSettings>('PUT', 'settings', input),
  removeKey: () => request<AskAiSettings>('DELETE', 'settings/key'),
  test: (input: { apiKey?: string; model?: string }) => request<AskAiTestResult>('POST', 'settings/test', input),
};
