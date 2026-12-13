import type { UIMessage } from 'ai';
import { useSyncExternalStore } from 'react';

/**
 * Ask AI widget state, shared by every Ask AI button (separate React roots)
 * and the widget. Mirrors the Ask Pulse widget: open / minimized to the dock /
 * maximized, dragged position, and the thread persist in sessionStorage so they
 * survive the dashboard's auto-refresh and page navigation.
 */
export type AskAiMode = 'closed' | 'open' | 'minimized' | 'maximized';
export type AskAiPos = { left: number; top: number } | null;

type AskAiState = {
  mode: AskAiMode;
  incidentId: string | null;
  /** AI SDK UI messages of the current thread (what useChat holds). */
  messages: UIMessage[];
  pos: AskAiPos;
  /** Bumped whenever a new thread starts, so the chat (useChat) is recreated. */
  session: number;
};

const STORE_KEY = 'opspilot-ask-ai-v2';
const EMPTY = { mode: 'closed', incidentId: null, messages: [] } as const;

function load(): AskAiState {
  const closed: AskAiState = { ...EMPTY, messages: [], pos: null, session: 1 };
  try {
    sessionStorage.removeItem('opspilot-ask-ai-v1'); // pre-AI-SDK format
    const raw = sessionStorage.getItem(STORE_KEY);
    if (!raw) return closed;
    const d = JSON.parse(raw) as Partial<AskAiState>;
    if (!d?.incidentId || !d.mode || d.mode === 'closed') return closed;
    return {
      mode: d.mode,
      incidentId: d.incidentId,
      messages: Array.isArray(d.messages) ? d.messages : [],
      pos: d.pos && typeof d.pos.left === 'number' && typeof d.pos.top === 'number' ? d.pos : null,
      session: typeof d.session === 'number' ? d.session : 1,
    };
  } catch {
    return closed;
  }
}

let state: AskAiState = load();
const listeners = new Set<() => void>();

function sync() {
  const visible = state.mode !== 'closed';
  // The dashboard's 15s auto-refresh skips reloading while this is set (same as Ask Pulse).
  if (visible) document.documentElement.setAttribute('data-ask-ai-open', '1');
  else document.documentElement.removeAttribute('data-ask-ai-open');
  try {
    if (visible) sessionStorage.setItem(STORE_KEY, JSON.stringify(state));
    else sessionStorage.removeItem(STORE_KEY);
  } catch {
    /* storage unavailable or full */
  }
}
sync();

function set(patch: Partial<AskAiState>) {
  state = { ...state, ...patch };
  sync();
  for (const l of listeners) l();
}

export function getAskAi(): AskAiState {
  return state;
}

/** Open for an incident: same incident restores the thread, a new one starts fresh. */
export function openAskAi(incidentId: string) {
  const mode: AskAiMode = state.mode === 'maximized' ? 'maximized' : 'open';
  if (incidentId === state.incidentId && state.mode !== 'closed') set({ mode });
  else set({ mode, incidentId, messages: [], session: state.session + 1 });
}

export function setAskAiMode(mode: AskAiMode) {
  // Closing keeps `session`, so the closing window keeps its chat for the exit animation.
  if (mode === 'closed') set({ ...EMPTY, messages: [] });
  else set({ mode });
}

export function setAskAiPos(pos: AskAiPos) {
  set({ pos });
}

/** Persist the thread (called by the chat when a reply settles). */
export function setAskAiMessages(messages: UIMessage[]) {
  if (state.mode === 'closed') return;
  set({ messages });
}

/** Start over on the same incident. */
export function newAskAiThread() {
  set({ messages: [], session: state.session + 1 });
}

export function useAskAi(): AskAiState {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => state,
  );
}
