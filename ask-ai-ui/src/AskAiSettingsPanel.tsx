import { ArrowLeftIcon, CheckCircle2Icon, KeyRoundIcon, Loader2Icon, XCircleIcon } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { cn } from '@/lib/utils';
import { askAiApi, errorMessage, type AskAiSettings } from './api';

/** Quick picks; any OpenAI model id can be typed. */
const MODELS = ['gpt-5.4-mini', 'gpt-5.4', 'gpt-5.5', 'gpt-5.4-nano'];

type Notice = { ok: boolean; text: string } | null;

/**
 * Ask AI settings: OpenAI API key + model, in stock shadcn/ui form styling.
 * The key goes to the OpsPilot API, which stores it server-side and only ever
 * returns a masked hint.
 */
export function AskAiSettingsPanel({
  settings,
  onChange,
  onBack,
  className,
}: {
  settings: AskAiSettings | null;
  onChange: (s: AskAiSettings) => void;
  onBack: () => void;
  className?: string;
}) {
  const [apiKey, setApiKey] = useState('');
  const [model, setModel] = useState(settings?.model ?? MODELS[0]);
  const [busy, setBusy] = useState<'save' | 'test' | 'remove' | null>(null);
  const [notice, setNotice] = useState<Notice>(null);

  const run = async (kind: 'save' | 'test' | 'remove', fn: () => Promise<Notice>) => {
    setBusy(kind);
    setNotice(null);
    try {
      setNotice(await fn());
    } catch (err) {
      setNotice({ ok: false, text: errorMessage(err) });
    } finally {
      setBusy(null);
    }
  };

  const save = (e?: FormEvent) => {
    e?.preventDefault();
    void run('save', async () => {
      const next = await askAiApi.saveSettings({ apiKey: apiKey.trim() || undefined, model: model.trim() });
      onChange(next);
      setApiKey('');
      return { ok: true, text: next.configured ? 'Saved. Ask AI is ready.' : 'Saved. Add an API key to start chatting.' };
    });
  };

  const test = () =>
    run('test', async () => {
      const r = await askAiApi.test({ apiKey: apiKey.trim() || undefined, model: model.trim() || undefined });
      return r.ok
        ? { ok: true, text: `Connected to ${r.model} (${r.latencyMs} ms).` }
        : { ok: false, text: r.error ?? 'The test failed.' };
    });

  const remove = () =>
    run('remove', async () => {
      const next = await askAiApi.removeKey();
      onChange(next);
      return { ok: true, text: next.configured ? 'Removed the saved key. Using OPENAI_API_KEY from .env.' : 'Removed the saved key.' };
    });

  const status = !settings
    ? 'Loading…'
    : settings.configured
      ? `Using ${settings.keyHint} from ${settings.source === 'env' ? 'OPENAI_API_KEY in .env' : 'saved settings'}`
      : 'No API key yet';

  return (
    <form onSubmit={save} className={cn('flex min-h-0 flex-1 flex-col gap-6 overflow-y-auto p-4', className)}>
      <div className="flex items-start gap-2">
        <Button type="button" variant="ghost" size="icon-sm" aria-label="Back to chat" onClick={onBack}>
          <ArrowLeftIcon />
        </Button>
        <div className="grid gap-1">
          <h3 className="text-sm leading-none font-semibold">Settings</h3>
          <p className="text-sm text-muted-foreground">Connect Ask AI to OpenAI.</p>
        </div>
      </div>

      <div className="flex items-center gap-2 text-sm">
        <Badge variant={settings?.configured ? 'secondary' : 'outline'}>
          <KeyRoundIcon />
          {settings?.configured ? 'Connected' : 'Not set up'}
        </Badge>
        <span className="truncate text-muted-foreground">{status}</span>
      </div>

      <div className="grid gap-2">
        <Label htmlFor="ask-ai-key">OpenAI API key</Label>
        <Input
          id="ask-ai-key"
          type="password"
          autoComplete="off"
          spellCheck={false}
          placeholder={settings?.keyHint ? `${settings.keyHint} saved. Paste a new key to replace it.` : 'sk-…'}
          value={apiKey}
          onChange={(e) => setApiKey(e.target.value)}
        />
        <p className="text-xs text-muted-foreground">
          Stored on the OpsPilot API server (<code>.opspilot/ask-ai.json</code>, git-ignored). It is never sent back to
          the browser.
        </p>
      </div>

      <div className="grid gap-2">
        <Label htmlFor="ask-ai-model">Model</Label>
        <Input
          id="ask-ai-model"
          spellCheck={false}
          placeholder={MODELS[0]}
          value={model}
          onChange={(e) => setModel(e.target.value)}
        />
        <div className="flex flex-wrap gap-1.5">
          {MODELS.map((m) => (
            <Button
              key={m}
              type="button"
              size="xs"
              variant={model === m ? 'secondary' : 'outline'}
              onClick={() => setModel(m)}
            >
              {m}
            </Button>
          ))}
        </div>
      </div>

      {notice && (
        <p
          role="status"
          className={cn('flex items-start gap-2 text-sm', notice.ok ? 'text-muted-foreground' : 'text-destructive')}
        >
          {notice.ok ? <CheckCircle2Icon className="mt-0.5 size-4 shrink-0" /> : <XCircleIcon className="mt-0.5 size-4 shrink-0" />}
          {notice.text}
        </p>
      )}

      <div className="mt-auto flex flex-wrap gap-2">
        <Button type="submit" disabled={busy !== null}>
          {busy === 'save' && <Loader2Icon className="animate-spin" />}
          Save
        </Button>
        <Button type="button" variant="outline" disabled={busy !== null} onClick={test}>
          {busy === 'test' && <Loader2Icon className="animate-spin" />}
          Test connection
        </Button>
        {settings?.source === 'settings' && (
          <Button type="button" variant="ghost" className="text-destructive" disabled={busy !== null} onClick={remove}>
            Remove key
          </Button>
        )}
      </div>
    </form>
  );
}
