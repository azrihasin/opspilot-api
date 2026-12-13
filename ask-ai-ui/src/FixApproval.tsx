import type { DynamicToolUIPart, ToolUIPart } from 'ai';
import { CheckIcon, WrenchIcon, XIcon } from 'lucide-react';
import { useEffect, useState } from 'react';
import {
  Confirmation,
  ConfirmationAction,
  ConfirmationActions,
  ConfirmationRejected,
  ConfirmationRequest,
  ConfirmationTitle,
  ConfirmationAccepted,
} from '@/components/ai-elements/confirmation';
import { Loader } from '@/components/ai-elements/loader';
import { Badge } from '@/components/ui/badge';

/** Input of the backend's apply_fix tool (see ask-ai.service.ts). */
type FixInput = {
  action?: string;
  image?: string;
  memoryLimit?: string;
  replicas?: number;
  summary?: string;
};

/** Output of apply_fix once the fix is queued. */
type FixQueued = { incidentId: string; commandId: string; type: string; status: string; summary: string };

type FixCommand = { id: string; status: string; result?: unknown; error?: string | null };

export type ApprovalResponder = (approvalId: string, approved: boolean) => void;

const ACTION_LABELS: Record<string, string> = {
  restart: 'Restart',
  set_image: 'Change image',
  set_memory: 'Change memory',
  scale: 'Scale',
};

/** The value the fix sets, e.g. "redis:7.2-alpine" or "3 replicas". */
function fixValue(input: FixInput | undefined): string | null {
  if (!input) return null;
  if (input.action === 'set_image') return input.image ?? null;
  if (input.action === 'set_memory') return input.memoryLimit ?? null;
  if (input.action === 'scale' && input.replicas !== undefined) return `${input.replicas} replicas`;
  return null;
}

/**
 * Approval card for a fix the model proposed with apply_fix, the Ask AI
 * equivalent of Ask Pulse's "Yes, apply via Pulse": nothing runs until the
 * user approves, then the agent applies it and the card shows live status.
 */
export function FixApproval({ part, onRespond }: { part: ToolUIPart | DynamicToolUIPart; onRespond: ApprovalResponder }) {
  const input = part.input as FixInput | undefined;
  const approval = part.approval;
  // What OpsPilot will actually run, written by the server when it checked the proposal.
  const plan = approval?.requestReason || input?.summary || 'Apply the proposed fix';
  const why = input?.summary && input.summary !== plan ? input.summary : null;
  const value = fixValue(input);
  const queued = part.state === 'output-available' ? (part.output as FixQueued) : null;

  if (part.state === 'input-streaming' || part.state === 'input-available') {
    return (
      <div className="flex items-center gap-2 text-sm text-muted-foreground">
        <Loader size={14} /> Preparing a fix…
      </div>
    );
  }

  return (
    <Confirmation approval={approval} state={part.state} className="w-full">
      <ConfirmationTitle className="flex flex-col gap-2">
        <span className="flex flex-wrap items-center gap-2 font-medium text-foreground">
          <WrenchIcon className="size-4" />
          {ACTION_LABELS[input?.action ?? ''] ?? 'Fix'}
          {value && (
            <Badge variant="secondary" className="font-mono">
              {value}
            </Badge>
          )}
        </span>
        <span className="text-foreground">{plan}</span>
        {why && <span>{why}</span>}
        <ConfirmationRequest>
          <span>The OpsPilot agent applies this on your host after you approve. Nothing runs until then.</span>
        </ConfirmationRequest>
        <ConfirmationAccepted>
          <span className="flex items-center gap-1.5">
            <CheckIcon className="size-4" /> You approved this fix.
          </span>
        </ConfirmationAccepted>
        <ConfirmationRejected>
          <span className="flex items-center gap-1.5">
            <XIcon className="size-4" />
            {approval?.isAutomatic
              ? `OpsPilot can't apply this: ${approval.reason ?? 'not allowed'}`
              : 'You denied this fix. Nothing was changed.'}
          </span>
        </ConfirmationRejected>
        {part.state === 'output-error' && <span className="text-destructive">Couldn't queue the fix: {part.errorText}</span>}
        {queued && <FixStatus queued={queued} />}
      </ConfirmationTitle>
      <ConfirmationActions>
        <ConfirmationAction variant="outline" onClick={() => approval && onRespond(approval.id, false)}>
          Deny
        </ConfirmationAction>
        <ConfirmationAction onClick={() => approval && onRespond(approval.id, true)}>Approve and apply</ConfirmationAction>
      </ConfirmationActions>
    </Confirmation>
  );
}

const STATUS: Record<string, { label: string; variant: 'default' | 'secondary' | 'destructive' | 'outline'; done: boolean }> = {
  pending: { label: 'Queued for the agent', variant: 'secondary', done: false },
  claimed: { label: 'Agent is applying it', variant: 'secondary', done: false },
  succeeded: { label: 'Applied', variant: 'default', done: true },
  failed: { label: 'Failed', variant: 'destructive', done: true },
  cancelled: { label: 'Cancelled (a newer fix replaced it)', variant: 'outline', done: true },
};

/** Polls the same endpoint as Ask Pulse until the agent reports a result. */
function FixStatus({ queued }: { queued: FixQueued }) {
  const [cmd, setCmd] = useState<FixCommand>({ id: queued.commandId, status: queued.status });
  const info = STATUS[cmd.status] ?? { label: cmd.status, variant: 'outline' as const, done: true };

  useEffect(() => {
    if (info.done) return;
    let stopped = false;
    const tick = async () => {
      try {
        const res = await fetch(`/dashboard/incidents/${encodeURIComponent(queued.incidentId)}/apply-status`, {
          cache: 'no-store',
        });
        const data = (await res.json()) as { commands?: FixCommand[] };
        const found = data.commands?.find((c) => c.id === queued.commandId);
        if (found && !stopped) setCmd(found);
      } catch {
        /* try again on the next tick */
      }
    };
    void tick();
    const timer = window.setInterval(tick, 3000);
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, [info.done, queued.commandId, queued.incidentId]);

  const detail = cmd.error || (typeof cmd.result === 'string' ? cmd.result : null);
  return (
    <span className="flex flex-col gap-1">
      <span className="flex items-center gap-2">
        {!info.done && <Loader size={14} />}
        <Badge variant={info.variant}>{info.label}</Badge>
      </span>
      {detail && <span className="font-mono text-xs break-words">{detail.slice(0, 400)}</span>}
    </span>
  );
}
