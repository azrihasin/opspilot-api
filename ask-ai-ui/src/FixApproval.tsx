import type { DynamicToolUIPart, ToolUIPart } from 'ai';
import { CheckIcon, WrenchIcon, XIcon } from 'lucide-react';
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

/** Output of apply_fix, streamed while the backend follows the fix (FixProgress in ask-ai.service.ts). */
type FixProgress = {
  phase?: 'queued' | 'applying' | 'verifying' | 'done';
  outcome?: 'recovered' | 'not_recovered' | 'failed' | 'cancelled' | 'unknown';
  detail?: string;
};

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
 * user approves. Then the card follows the fix until the workload has
 * recovered, or clearly has not. `busy` is false once the reply has ended.
 */
export function FixApproval({
  part,
  busy,
  onRespond,
}: {
  part: ToolUIPart | DynamicToolUIPart;
  busy: boolean;
  onRespond: ApprovalResponder;
}) {
  const input = part.input as FixInput | undefined;
  const approval = part.approval;
  // What OpsPilot will actually run, written by the server when it checked the proposal.
  const plan = approval?.requestReason || input?.summary || 'Apply the proposed fix';
  const why = input?.summary && input.summary !== plan ? input.summary : null;
  const value = fixValue(input);
  const progress = part.state === 'output-available' ? (part.output as FixProgress) : null;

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
        {part.state === 'output-error' && <span className="text-destructive">Couldn't run the fix: {part.errorText}</span>}
        {progress && <FixStatus progress={progress} busy={busy} />}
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

type Status = { label: string; variant: 'default' | 'secondary' | 'destructive' | 'outline' };

const PHASES: Record<string, Status> = {
  queued: { label: 'Queued for the agent', variant: 'secondary' },
  applying: { label: 'Agent is applying it', variant: 'secondary' },
  verifying: { label: 'Applied, checking recovery', variant: 'secondary' },
};

const OUTCOMES: Record<string, Status> = {
  recovered: { label: 'Solved: workload is healthy', variant: 'default' },
  not_recovered: { label: 'Applied, but still failing', variant: 'destructive' },
  failed: { label: 'Could not be applied', variant: 'destructive' },
  cancelled: { label: 'Cancelled (a newer fix replaced it)', variant: 'outline' },
  unknown: { label: 'Result not known yet', variant: 'outline' },
};

/** Where the fix is now, or how it ended. */
function FixStatus({ progress, busy }: { progress: FixProgress; busy: boolean }) {
  const running = progress.phase !== 'done' && busy;
  const status =
    progress.phase === 'done'
      ? OUTCOMES[progress.outcome ?? 'unknown']
      : running
        ? PHASES[progress.phase ?? 'queued']
        : { label: 'Stopped watching this fix', variant: 'outline' as const };
  return (
    <span className="flex flex-col gap-1" aria-live="polite">
      <span className="flex items-center gap-2">
        {running && <Loader size={14} />}
        <Badge variant={status.variant}>{status.label}</Badge>
      </span>
      {progress.detail && <span className="font-mono text-xs break-words">{progress.detail.slice(0, 400)}</span>}
    </span>
  );
}
