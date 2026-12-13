import { useChat } from '@ai-sdk/react';
import {
  DefaultChatTransport,
  getToolName,
  isToolUIPart,
  lastAssistantMessageIsCompleteWithApprovalResponses,
  type UIMessage,
} from 'ai';
import {
  KeyRoundIcon,
  Maximize2Icon,
  Minimize2Icon,
  MinusIcon,
  RotateCcwIcon,
  SettingsIcon,
  SparklesIcon,
  XIcon,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type PointerEvent, type ReactNode } from 'react';
import {
  Conversation,
  ConversationContent,
  ConversationEmptyState,
  ConversationScrollButton,
} from '@/components/ai-elements/conversation';
import { Loader } from '@/components/ai-elements/loader';
import { Message, MessageContent, MessageResponse } from '@/components/ai-elements/message';
import {
  PromptInput,
  PromptInputBody,
  PromptInputFooter,
  PromptInputSubmit,
  PromptInputTextarea,
  PromptInputTools,
  type PromptInputMessage,
} from '@/components/ai-elements/prompt-input';
import { Suggestion, Suggestions } from '@/components/ai-elements/suggestion';
import { Tool, ToolContent, ToolHeader, ToolInput, ToolOutput } from '@/components/ai-elements/tool';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { usePresence } from '@/lib/use-presence';
import { cn } from '@/lib/utils';
import { AskAiSettingsPanel } from './AskAiSettingsPanel';
import { FixApproval, type ApprovalResponder } from './FixApproval';
import { askAiApi, CHAT_API, errorMessage, type AskAiSettings } from './api';
import { getAskAi, setAskAiMessages, setAskAiMode, setAskAiPos, useAskAi } from './store';

type Incident = {
  id: string;
  type?: string;
  title?: string;
  severity?: string;
  resource?: string;
  agent?: { hostname?: string; clusterName?: string };
};

const SUGGESTIONS = ['Why did this fail?', 'How do I fix it?', 'Fix it for me'];

/** Friendly names for the backend's tools (see ask-ai.service.ts). */
const TOOL_TITLES: Record<string, string> = {
  get_incident: 'Read incident',
  list_incidents: 'List recent incidents',
  list_agents: 'List agents',
  get_agent_live: 'Read live inventory',
  get_workload: 'Check current state',
  get_fix_status: 'Check fix status',
  apply_fix: 'Apply fix',
};

/** True until the first render: windows restored from sessionStorage then skip their entrance animation. */
let pageLoad = true;

/** Keep a dragged window fully on screen. */
function clamp(el: HTMLElement | null, left: number, top: number) {
  const w = el?.offsetWidth ?? 420;
  const h = el?.offsetHeight ?? 640;
  return {
    left: Math.min(Math.max(0, window.innerWidth - w), Math.max(0, left)),
    top: Math.min(Math.max(0, window.innerHeight - h), Math.max(0, top)),
  };
}

function IconAction({
  label,
  onClick,
  active,
  children,
}: {
  label: string;
  onClick: () => void;
  active?: boolean;
  children: ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          variant={active ? 'secondary' : 'ghost'}
          size="icon-sm"
          aria-label={label}
          aria-pressed={active}
          onClick={onClick}
        >
          {children}
        </Button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}

/**
 * shadcn/ui motion (tw-animate-css), as used by Dialog / Popover / Tooltip:
 * fade + zoom 95% + a short slide, 200ms, driven by data-state="open|closed".
 */
const ENTER_EXIT = cn(
  'animation-duration-200',
  'data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95 data-[state=open]:slide-in-from-bottom-2',
  'data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95 data-[state=closed]:slide-out-to-bottom-2',
  'data-[state=closed]:fill-mode-forwards data-[state=closed]:pointer-events-none',
  'data-[skip-enter]:animate-none! motion-reduce:animate-none!',
);

type Presence = ReturnType<typeof usePresence>;

function presenceProps(p: Presence) {
  return {
    'data-state': p.state,
    'data-skip-enter': p.skipEnter ? '' : undefined,
    onAnimationEnd: p.onAnimationEnd,
  };
}

/**
 * Dock tab shown while minimized, like Ask Pulse's dock. When Pulse is also
 * minimized, sit right next to its dock instead of on top of it.
 */
function AskAiDock({ presence, busy }: { presence: Presence; busy: boolean }) {
  const [left, setLeft] = useState<number | null>(null);

  useEffect(() => {
    const pulse = document.getElementById('ask-widget');
    const update = () => {
      const dock = document.getElementById('ask-dock');
      const pulseDocked = pulse && !pulse.hidden && pulse.classList.contains('minimized') && dock;
      setLeft(pulseDocked ? dock.getBoundingClientRect().right + 10 : null);
    };
    update();
    const mo = pulse ? new MutationObserver(update) : null;
    if (pulse) mo?.observe(pulse, { attributes: true, attributeFilter: ['class', 'hidden'] });
    window.addEventListener('resize', update);
    return () => {
      mo?.disconnect();
      window.removeEventListener('resize', update);
    };
  }, []);

  return (
    // Outer div positions (translate), inner div animates (tw-animate uses transform too).
    <div
      className="fixed bottom-[0.85rem] z-[85]"
      style={left == null ? { left: '50%', transform: 'translateX(-50%)' } : { left }}
    >
      <div
        {...presenceProps(presence)}
        className={cn('origin-bottom rounded-2xl border bg-background/80 p-2 shadow-lg backdrop-blur', ENTER_EXIT)}
      >
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              size="icon-lg"
              className="size-12 rounded-xl"
              aria-label="Open Ask AI"
              onClick={() => setAskAiMode('open')}
            >
              {busy ? <Loader size={20} /> : <SparklesIcon className="size-5" />}
            </Button>
          </TooltipTrigger>
          <TooltipContent>{busy ? 'Ask AI is answering…' : 'Ask AI'}</TooltipContent>
        </Tooltip>
      </div>
    </div>
  );
}

function MessageParts({
  message,
  busy,
  onRespond,
}: {
  message: UIMessage;
  busy: boolean;
  onRespond: ApprovalResponder;
}) {
  return (
    <>
      {message.parts.map((part, i) => {
        if (part.type === 'text') {
          return message.role === 'assistant' ? (
            <MessageResponse key={i}>{part.text}</MessageResponse>
          ) : (
            <span key={i} className="whitespace-pre-wrap">
              {part.text}
            </span>
          );
        }
        if (isToolUIPart(part)) {
          const name = getToolName(part);
          // Fixes get an approval card instead of a tool log (see FixApproval).
          if (name === 'apply_fix') return <FixApproval key={i} part={part} busy={busy} onRespond={onRespond} />;
          return (
            <Tool key={i}>
              <ToolHeader type={`tool-${name}`} state={part.state} title={TOOL_TITLES[name] ?? name} />
              <ToolContent>
                <ToolInput input={part.input} />
                <ToolOutput output={part.output} errorText={part.errorText} />
              </ToolContent>
            </Tool>
          );
        }
        return null;
      })}
    </>
  );
}

/**
 * Ask AI floating chat window, the equivalent of the Ask Pulse widget
 * (draggable, maximize / minimize to dock / close), built from stock
 * shadcn/ui + AI Elements components, streaming answers with the AI SDK.
 */
export function AskAiWidget() {
  const { session } = useAskAi();
  useEffect(() => {
    pageLoad = false;
  }, []);
  // A new thread (new incident, or reopened after closing) gets a fresh useChat.
  return <AskAiSession key={session} />;
}

function AskAiSession() {
  const live = useAskAi();
  const windowShown = live.mode === 'open' || live.mode === 'maximized';
  const [restored] = useState(pageLoad);
  const win = usePresence(windowShown, restored);
  const dock = usePresence(live.mode === 'minimized', restored);

  // While the exit animation plays, keep rendering the last visible state
  // (closing resets the store, which would otherwise blank the window mid-fade).
  const lastShown = useRef(live);
  if (windowShown) lastShown.current = live;
  const { mode, incidentId, pos } = windowShown ? live : lastShown.current;

  const [incident, setIncident] = useState<Incident | null>(null);
  const [settings, setSettings] = useState<AskAiSettings | null>(null);
  const [view, setView] = useState<'chat' | 'settings'>('chat');
  const [dragging, setDragging] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null);
  const drag = useRef<{ dx: number; dy: number } | null>(null);
  const maximized = mode === 'maximized';

  // --- AI SDK chat -----------------------------------------------------------
  const [initialMessages] = useState(() => getAskAi().messages);
  const transport = useMemo(
    () => new DefaultChatTransport({ api: CHAT_API, body: { incidentId } }),
    // The transport is fixed for this session (one session = one incident).
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );
  const { messages, sendMessage, status, stop, error, clearError, regenerate, addToolApprovalResponse } = useChat({
    id: `ask-ai-${live.session}`,
    messages: initialMessages,
    transport,
    throttle: 50,
    // After the user approves or denies a fix, send the answer back so the
    // server runs (or skips) it, waits for the outcome, and the model goes on
    // from there (done, or a next fix to approve).
    sendAutomaticallyWhen: lastAssistantMessageIsCompleteWithApprovalResponses,
  });
  const respondToFix: ApprovalResponder = (approvalId, approved) =>
    void addToolApprovalResponse({ id: approvalId, approved });
  const busy = status === 'submitted' || status === 'streaming';

  // Persist the thread once a reply settles (survives refresh / navigation).
  useEffect(() => {
    if (status === 'ready' || status === 'error') setAskAiMessages(messages);
  }, [status, messages]);

  // Stop streaming when the window is closed or this thread is replaced
  // (minimizing to the dock keeps the reply going).
  const stopRef = useRef(stop);
  stopRef.current = stop;
  useEffect(() => {
    if (live.mode === 'closed') void stopRef.current();
  }, [live.mode]);
  useEffect(() => () => void stopRef.current(), []);

  useEffect(() => {
    askAiApi
      .getSettings()
      .then(setSettings)
      .catch(() => setSettings(null));
  }, []);

  useEffect(() => {
    setIncident(null);
    if (!incidentId) return;
    const ctrl = new AbortController();
    fetch(`/v1/incidents/${encodeURIComponent(incidentId)}`, { signal: ctrl.signal })
      .then((r) => (r.ok ? r.json() : null))
      .then((data: Incident | null) => setIncident(data))
      .catch(() => undefined);
    return () => ctrl.abort();
  }, [incidentId]);

  // Keep a dragged window on screen when the browser is resized.
  useEffect(() => {
    const onResize = () => {
      const p = getAskAi().pos;
      if (p) setAskAiPos(clamp(boxRef.current, p.left, p.top));
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const configured = settings?.configured ?? false;

  const send = (text: string) => {
    const t = text.trim();
    if (!t || busy) return;
    if (!configured) {
      setView('settings');
      return;
    }
    clearError();
    void sendMessage({ text: t });
  };
  const onSubmit = (msg: PromptInputMessage) => {
    // The submit button turns into "stop" while a reply streams.
    if (busy) {
      void stop();
      return;
    }
    send(msg.text);
  };

  // Drag by the header, like Ask Pulse (not while maximized).
  const onPointerDown = (e: PointerEvent<HTMLElement>) => {
    if (mode !== 'open' || e.button !== 0) return;
    if ((e.target as HTMLElement).closest('button')) return;
    const rect = boxRef.current!.getBoundingClientRect();
    drag.current = { dx: e.clientX - rect.left, dy: e.clientY - rect.top };
    e.currentTarget.setPointerCapture(e.pointerId);
    setDragging(true);
    e.preventDefault();
  };
  const onPointerMove = (e: PointerEvent<HTMLElement>) => {
    if (!drag.current) return;
    setAskAiPos(clamp(boxRef.current, e.clientX - drag.current.dx, e.clientY - drag.current.dy));
  };
  const onPointerUp = () => {
    drag.current = null;
    setDragging(false);
  };

  const subtitle = incident
    ? [incident.type, incident.resource, incident.agent?.hostname].filter(Boolean).join(' · ')
    : `Incident ${incidentId}`;
  const inner = maximized ? 'mx-auto w-full max-w-3xl' : '';

  // Position with numeric values only, so maximize / restore can transition
  // between them (anchored to the dragged corner, or to bottom-right).
  const geometry = maximized
    ? pos
      ? { left: 0, top: 0 }
      : { right: 0, bottom: 0 }
    : pos
      ? { left: pos.left, top: pos.top }
      : { right: '1.15rem', bottom: '1.15rem' };

  const last = messages[messages.length - 1];
  const waitingForFirstToken = status === 'submitted' || (status === 'streaming' && last?.role === 'user');

  return (
    <>
      {dock.mounted && <AskAiDock presence={dock} busy={busy} />}
      {win.mounted && (
        <div
          ref={boxRef}
          role="dialog"
          aria-label="Ask AI"
          {...presenceProps(win)}
          style={geometry}
          className={cn(
            'fixed flex flex-col overflow-hidden border bg-background text-foreground',
            // Maximize / restore: smooth resize like shadcn Sheet (ease-in-out, 300ms).
            'transition-[left,top,right,bottom,width,height,border-radius,box-shadow,border-color] duration-300 ease-in-out motion-reduce:transition-none',
            dragging && 'transition-none',
            ENTER_EXIT,
            maximized
              ? 'z-[125] h-full w-full rounded-none border-transparent shadow-none'
              : 'z-[85] h-[min(640px,calc(100vh-2.4rem))] w-[min(420px,calc(100vw-1.5rem))] rounded-xl shadow-lg',
            pos || maximized ? 'origin-center' : 'origin-bottom-right',
          )}
        >
          <header
            className={cn(
              'flex touch-none items-center gap-3 border-b px-4 py-3 select-none',
              mode === 'open' && 'cursor-grab active:cursor-grabbing',
            )}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={onPointerUp}
          >
            <div className="flex size-8 shrink-0 items-center justify-center rounded-md bg-primary text-primary-foreground">
              <SparklesIcon className="size-4" />
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2 text-sm font-semibold">
                Ask AI
                {incident?.severity && (
                  <Badge variant={incident.severity === 'critical' ? 'destructive' : 'secondary'}>
                    {incident.severity}
                  </Badge>
                )}
              </div>
              <p className="truncate text-xs text-muted-foreground" title={subtitle}>
                {subtitle}
              </p>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              <IconAction
                label="Settings"
                active={view === 'settings'}
                onClick={() => setView(view === 'settings' ? 'chat' : 'settings')}
              >
                <SettingsIcon />
              </IconAction>
              <IconAction
                label={maximized ? 'Restore' : 'Maximize'}
                onClick={() => setAskAiMode(maximized ? 'open' : 'maximized')}
              >
                {maximized ? <Minimize2Icon /> : <Maximize2Icon />}
              </IconAction>
              <IconAction label="Minimize to dock" onClick={() => setAskAiMode('minimized')}>
                <MinusIcon />
              </IconAction>
              <IconAction label="Close" onClick={() => setAskAiMode('closed')}>
                <XIcon />
              </IconAction>
            </div>
          </header>

          {view === 'settings' ? (
            <AskAiSettingsPanel
              className={inner}
              settings={settings}
              onChange={(s) => {
                setSettings(s);
                clearError();
              }}
              onBack={() => setView('chat')}
            />
          ) : (
            <>
              <Conversation className="min-h-0 flex-1">
                <ConversationContent className={inner}>
                  {messages.length === 0 ? (
                    settings && !configured ? (
                      <ConversationEmptyState
                        icon={<KeyRoundIcon className="size-6" />}
                        title="Connect Ask AI to OpenAI"
                        description="Add your OpenAI API key in settings to start asking about this incident."
                      >
                        <div className="flex flex-col items-center gap-3">
                          <div className="text-muted-foreground">
                            <KeyRoundIcon className="size-6" />
                          </div>
                          <div className="space-y-1">
                            <h3 className="text-sm font-medium">Connect Ask AI to OpenAI</h3>
                            <p className="text-sm text-muted-foreground">
                              Add your OpenAI API key in settings to start asking about this incident.
                            </p>
                          </div>
                          <Button onClick={() => setView('settings')}>
                            <SettingsIcon />
                            Open settings
                          </Button>
                        </div>
                      </ConversationEmptyState>
                    ) : (
                      <ConversationEmptyState
                        icon={<SparklesIcon className="size-6" />}
                        title="Ask AI about this incident"
                        description={incident?.title || 'Ask what happened, why, or how to fix it.'}
                      />
                    )
                  ) : (
                    messages.map((m) => (
                      <Message from={m.role} key={m.id}>
                        <MessageContent>
                          <MessageParts message={m} busy={busy} onRespond={respondToFix} />
                        </MessageContent>
                      </Message>
                    ))
                  )}
                  {waitingForFirstToken && (
                    <div className="flex items-center gap-2 text-sm text-muted-foreground">
                      <Loader /> Thinking…
                    </div>
                  )}
                  {error && (
                    <div
                      role="alert"
                      className="flex items-start justify-between gap-3 rounded-md border border-destructive/50 px-3 py-2 text-sm text-destructive"
                    >
                      <span>{errorMessage(error)}</span>
                      <Button
                        variant="outline"
                        size="xs"
                        onClick={() => {
                          clearError();
                          void regenerate();
                        }}
                      >
                        <RotateCcwIcon />
                        Retry
                      </Button>
                    </div>
                  )}
                </ConversationContent>
                <ConversationScrollButton />
              </Conversation>

              <div className={cn('flex flex-col gap-3 p-4', inner)}>
                {messages.length === 0 && configured && (
                  <Suggestions>
                    {SUGGESTIONS.map((s) => (
                      <Suggestion key={s} suggestion={s} onClick={send} />
                    ))}
                  </Suggestions>
                )}
                <PromptInput onSubmit={onSubmit}>
                  <PromptInputBody>
                    <PromptInputTextarea />
                  </PromptInputBody>
                  <PromptInputFooter>
                    <PromptInputTools>
                      {settings?.configured && (
                        <span className="px-2 text-xs text-muted-foreground">{settings.model}</span>
                      )}
                    </PromptInputTools>
                    <PromptInputSubmit status={status} />
                  </PromptInputFooter>
                </PromptInput>
              </div>
            </>
          )}
        </div>
      )}
    </>
  );
}
