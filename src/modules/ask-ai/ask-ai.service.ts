import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import type { Response } from 'express';
import { setTimeout as sleep } from 'node:timers/promises';
import type { UIMessage } from 'ai' with { 'resolution-mode': 'import' };
import { z } from 'zod';
import { AgentsService } from '../agents/agents.service';
import { ASK_LLM_ACTIONS, resolveAskOptionParams, sanitizeLlmOptions } from '../incidents/ask-agent';
import {
  buildAgentFixPlan,
  isDockerContainerIncident,
  mergeClusterPrefill,
  resolveApplyPrefill,
  resolveContainerTarget,
  resolveDeploymentTarget,
} from '../incidents/auto-fix';
import { ClusterPrefillService } from '../incidents/cluster-prefill.service';
import { IncidentsService } from '../incidents/incidents.service';
import { AskAiSettingsService, validateKey, validateModel } from './ask-ai-settings.service';
import {
  imageHistory,
  nextAfterFix,
  noChangeReason,
  RecoveryCheck,
  workloadItems,
  type FixOutcome,
  type FixTarget,
  type ImageUse,
} from './fix-followup';

/**
 * The AI SDK (`ai`, `@ai-sdk/openai`) ships as ES modules only, and this API
 * compiles to CommonJS, so load it with a real dynamic import (kept as-is by
 * TypeScript's `nodenext` module setting) and cache it.
 */
const loadAiSdk = () => Promise.all([import('ai'), import('@ai-sdk/openai')]);
let aiSdk: ReturnType<typeof loadAiSdk> | undefined;
const getAiSdk = () => (aiSdk ??= loadAiSdk());

/** Max characters of JSON a tool returns to the model. */
const TOOL_OUTPUT_LIMIT = 12_000;
const MAX_STEPS = 8;

/** How often to look for news from the agent while following a fix. */
const FOLLOW_POLL_MS = 2_000;
/** Give up if the agent hasn't applied the fix by then (heartbeats are ~10 s apart). */
const APPLY_TIMEOUT_MS = 90_000;
/** After this many fixes in a row that did not help, leave it to a person. */
const MAX_FAILED_FIXES = 3;
/** Give up waiting for the workload to settle after the fix was applied. */
const RECOVERY_TIMEOUT_MS = 180_000;

type IncidentRow = Awaited<ReturnType<IncidentsService['getById']>>;

/** What the model may propose (the same allowlist as Ask Pulse's chips). */
const fixInputSchema = z.object({
  action: z.enum(ASK_LLM_ACTIONS).describe('restart | set_image | set_memory | scale'),
  image: z.string().optional().describe('set_image: full image reference, e.g. redis:7.2-alpine'),
  memoryLimit: z.string().optional().describe('set_memory: Kubernetes quantity, e.g. 512Mi or 1Gi'),
  replicas: z.number().int().min(0).max(50).optional().describe('scale: desired replica count'),
  summary: z.string().max(240).describe('One sentence for the approval card: what changes and why'),
});
type FixInput = z.infer<typeof fixInputSchema>;

/**
 * Output of apply_fix. Streamed to the approval card as it changes; the last
 * one (phase "done") is what the model gets.
 */
export type FixProgress = {
  incidentId: string;
  commandId: string;
  summary: string;
  phase: 'queued' | 'applying' | 'verifying' | 'done';
  outcome?: FixOutcome;
  detail: string;
  /** What the model should do now, when the fix did not solve it. */
  next?: string;
};

/** State of one chat request, shared by its tools and the model loop. */
type ChatTurn = {
  /** Fixes in a row, before this request, that did not help. */
  failedFixes: number;
  /** The last fix failed and a clear next one exists, so the model must propose it. */
  mustProposeFix: boolean;
};

@Injectable()
export class AskAiService {
  private readonly logger = new Logger(AskAiService.name);
  /**
   * Fix command queued for each approved tool call. The browser sends the
   * whole chat each time, so without this a replayed approval would queue the
   * same fix again. A replay (page reloaded while the fix was running) follows
   * the first command instead. In memory: a restart clears it.
   */
  private readonly fixCommands = new Map<string, Promise<string>>();

  constructor(
    private readonly settings: AskAiSettingsService,
    private readonly incidents: IncidentsService,
    private readonly agents: AgentsService,
    private readonly clusterPrefill: ClusterPrefillService,
  ) {}

  /**
   * Streams an answer for the Ask AI chat as an AI SDK UI message stream
   * (consumed by `useChat` from `@ai-sdk/react` in ask-ai-ui).
   */
  async chat(body: { messages?: unknown; incidentId?: unknown }, res: Response): Promise<void> {
    const cfg = this.settings.resolve();
    if (!cfg) {
      res.status(409).json({ message: 'Ask AI is not set up. Add an OpenAI API key in Ask AI settings.' });
      return;
    }
    if (!Array.isArray(body?.messages) || body.messages.length === 0) {
      throw new BadRequestException('messages is required');
    }
    const messages = body.messages as UIMessage[];
    const incidentId = typeof body.incidentId === 'string' && body.incidentId ? body.incidentId : null;

    const [ai, { createOpenAI }] = await getAiSdk();
    const openai = createOpenAI({ apiKey: cfg.apiKey, baseURL: cfg.baseURL });
    const turn: ChatTurn = { failedFixes: countFailedFixes(messages), mustProposeFix: false };
    const tools = this.buildTools(ai.tool, incidentId, turn);
    const incident = incidentId ? await this.incidents.getById(incidentId).catch(() => null) : null;

    // Stop calling the model if the browser goes away (widget closed, page left).
    const abort = new AbortController();
    res.on('close', () => {
      if (!res.writableFinished) abort.abort();
    });

    const result = ai.streamText({
      model: openai(cfg.model),
      instructions: systemPrompt(incident),
      messages: await ai.convertToModelMessages(messages, { tools, ignoreIncompleteToolCalls: true }),
      tools,
      // Fixes never run on the model's say-so: each apply_fix call is checked
      // here, then shown to the user as an approval card (like Ask Pulse's
      // "Yes, apply via Pulse"). Invalid proposals are denied with the reason
      // so the model can correct them. Approvals are HMAC-signed so the
      // browser can't approve a fix the model didn't propose.
      toolApproval: {
        apply_fix: async (input) => {
          if (!incidentId) return { type: 'denied', reason: 'No incident is open in Ask AI.' };
          try {
            const { plan } = await this.planFix(incidentId, input);
            return { type: 'user-approval', reason: plan.summary };
          } catch (error) {
            return { type: 'denied', reason: describeError(error) };
          }
        },
      },
      experimental_toolApprovalSecret: this.settings.approvalSecret(),
      stopWhen: ai.isStepCount(MAX_STEPS),
      // After a fix that did not help, models tend to end with "I can roll it
      // back if you want". Make them put it on an approval card instead.
      prepareStep: ({ steps }) =>
        turn.mustProposeFix && !steps.some((s) => s.toolCalls.some((c) => c.toolName === 'apply_fix'))
          ? { toolChoice: { type: 'tool', toolName: 'apply_fix' } }
          : undefined,
      abortSignal: abort.signal,
      onError: ({ error }) => this.logger.warn(`Ask AI stream failed: ${describeError(error)}`),
    });

    await ai.pipeUIMessageStreamToResponse({
      response: res,
      stream: ai.toUIMessageStream({
        stream: result.stream,
        tools,
        originalMessages: messages,
        onError: (error) => friendlyError(error),
      }),
    });
  }

  /** Check a key/model (the saved ones, or unsaved values from the form) with a tiny request. */
  async test(input: { apiKey?: unknown; model?: unknown }) {
    const saved = this.settings.resolve();
    const apiKey = input?.apiKey && String(input.apiKey).trim() ? validateKey(input.apiKey) : saved?.apiKey;
    const model = input?.model && String(input.model).trim() ? validateModel(input.model) : saved?.model;
    if (!apiKey || !model) {
      return { ok: false, error: 'No OpenAI API key to test. Enter one first.' };
    }
    const [ai, { createOpenAI }] = await getAiSdk();
    const openai = createOpenAI({ apiKey, baseURL: saved?.baseURL ?? (process.env.OPENAI_BASE_URL?.trim() || undefined) });
    const started = Date.now();
    try {
      await ai.generateText({
        model: openai(model),
        prompt: 'Reply with the single word OK.',
        maxRetries: 0,
        abortSignal: AbortSignal.timeout(30_000),
      });
      return { ok: true, model, latencyMs: Date.now() - started };
    } catch (error) {
      return { ok: false, model, error: friendlyError(error) };
    }
  }

  /**
   * Check a proposed fix exactly as Ask Pulse's apply endpoint does
   * (POST /dashboard/incidents/:id/ask-agent/apply): same allowlist, same
   * prefill from the live cluster, same agent fix plan.
   */
  private async planFix(incidentId: string, input: FixInput) {
    const { incident, target, prefill, live, history } = await this.loadWorkload(incidentId);
    if (!target) {
      throw new Error('This incident has no Deployment or Docker container that OpsPilot can fix.');
    }
    const [option] = sanitizeLlmOptions(
      [
        {
          action: input.action,
          label: input.summary || input.action,
          detail: input.summary,
          image: input.image,
          memoryLimit: input.memoryLimit,
          replicas: input.replicas === undefined ? undefined : String(input.replicas),
        },
      ],
      prefill,
    );
    if (!option) throw new Error(`Invalid ${input.action} fix: check the value and propose again.`);
    if (option.needsInput) {
      throw new Error(`A ${option.needsInput} value is required. Ask the user for it, then propose the fix again.`);
    }
    if (isDockerContainerIncident(incident) && option.action !== 'restart' && option.action !== 'set_image') {
      throw new Error(`Docker containers support only restart and set_image, not ${option.action}.`);
    }
    const params = resolveAskOptionParams(option);
    // Kubernetes accepts a patch that changes nothing, and the agent then
    // reports success while the workload stays broken. Refuse it up front.
    if (target.kind === 'deployment') {
      const current = live
        ? { image: prefill.currentImage, memoryLimit: prefill.memoryLimit, replicas: prefill.desiredReplicas }
        : // Without live cluster access, the incident only proves which image can't be pulled.
          { image: incident.type === 'ImagePullBackOff' ? prefill.currentImage : undefined };
      const reason = noChangeReason(params, current, history);
      if (reason) throw new Error(reason);
    }
    const plan = buildAgentFixPlan(incident, params);
    return { params, plan, target };
  }

  /** The workload behind an incident: what runs now, and which images it used before. */
  private async loadWorkload(incidentId: string) {
    const incident = await this.incidents.getById(incidentId);
    let prefill = resolveApplyPrefill(incident);
    let target: FixTarget | null = null;
    let live = false;
    let history: ImageUse[] = [];
    const deploy = resolveDeploymentTarget(incident);
    const container = resolveContainerTarget(incident);
    if (container) {
      target = { kind: 'container', name: container.container };
    } else if (deploy.deployment) {
      target = { kind: 'deployment', namespace: deploy.namespace, name: deploy.deployment };
      const [sniffed, recorded] = await Promise.all([
        this.clusterPrefill.sniffDeploymentContainer(deploy.namespace, deploy.deployment, prefill.container || undefined),
        this.incidents.deploymentRollouts(incident.agentId, deploy.namespace, deploy.deployment),
      ]);
      if (sniffed) {
        prefill = mergeClusterPrefill(prefill, sniffed);
        live = true;
      }
      history = imageHistory(recorded.rollouts, prefill.container, recorded.failedImages);
    }
    return { incident, target, prefill, live, history };
  }

  /** The workload's pods or container in the agent's latest heartbeat. */
  private async readInventory(agentId: string, target: FixTarget) {
    const agent = await this.agents.getAgent(agentId);
    const docker = target.kind === 'container';
    return {
      agentStatus: agent.status,
      at: docker ? agent.containerInventoryAt : agent.podInventoryAt,
      items: workloadItems(docker ? agent.containerInventory : agent.podInventory, target),
    };
  }

  /**
   * Follow an approved fix to its real end: the agent applies it, then the
   * workload has to stay healthy over several heartbeats. Yields progress for
   * the approval card; the last value is the result the model acts on.
   */
  private async *followFix(
    base: Pick<FixProgress, 'incidentId' | 'commandId' | 'summary'>,
    target: FixTarget,
    replicas: number | undefined,
    signal: AbortSignal | undefined,
  ): AsyncGenerator<FixProgress> {
    const done = (outcome: FixOutcome, detail: string): FixProgress => ({ ...base, phase: 'done', outcome, detail });
    yield { ...base, phase: 'queued', detail: 'Waiting for the agent to pick it up' };

    let cmd = await this.incidents.getFixCommand(base.commandId);
    const queuedAt = Date.now();
    let applying = false;
    while (cmd && (cmd.status === 'pending' || cmd.status === 'claimed')) {
      if (cmd.status === 'claimed' && !applying) {
        applying = true;
        yield { ...base, phase: 'applying', detail: 'The agent is applying it' };
      }
      if (Date.now() - queuedAt > APPLY_TIMEOUT_MS) {
        yield done('unknown', 'The agent has not applied this fix yet. Check that the agent is online.');
        return;
      }
      await sleep(FOLLOW_POLL_MS, undefined, { signal });
      cmd = await this.incidents.getFixCommand(base.commandId);
    }
    if (!cmd || cmd.status === 'cancelled') {
      yield done('cancelled', 'A newer fix replaced this one before it ran.');
      return;
    }
    if (cmd.status !== 'succeeded') {
      yield done('failed', cmd.error || 'The agent could not apply this fix.');
      return;
    }

    const appliedAt = cmd.completedAt ?? new Date();
    const check = new RecoveryCheck(replicas);
    const deadline = Date.now() + RECOVERY_TIMEOUT_MS;
    let seenAt = appliedAt.getTime();
    let shown = 'Applied. Checking that the workload recovers';
    yield { ...base, phase: 'verifying', detail: shown };
    while (Date.now() < deadline) {
      const inventory = await this.readInventory(cmd.agentId, target);
      // Only count each heartbeat once, and only those sent after the fix.
      if (inventory.at && inventory.at.getTime() > seenAt) {
        seenAt = inventory.at.getTime();
        const outcome = check.add(inventory.items);
        if (outcome) {
          yield done(outcome, check.last.detail);
          return;
        }
        if (check.last.detail !== shown) {
          shown = check.last.detail;
          yield { ...base, phase: 'verifying', detail: shown };
        }
      }
      await sleep(FOLLOW_POLL_MS, undefined, { signal });
    }
    yield done(check.timeout(), check.last.detail);
  }

  /** Run an approved fix and, if it did not help, work out what comes next. */
  private async *runFix(
    incidentId: string | null,
    input: FixInput,
    toolCallId: string,
    signal: AbortSignal | undefined,
    turn: ChatTurn,
  ): AsyncGenerator<FixProgress> {
    for await (const progress of this.startFix(incidentId, input, toolCallId, signal)) {
      if (progress.outcome !== 'not_recovered' && progress.outcome !== 'failed') {
        yield progress;
        continue;
      }
      const { prefill, history } = await this.loadWorkload(progress.incidentId);
      const giveUp = turn.failedFixes + 1 >= MAX_FAILED_FIXES;
      const { next, rollback } = nextAfterFix(prefill.currentImage, history, giveUp);
      turn.mustProposeFix = input.action === 'set_image' && rollback !== null;
      yield { ...progress, next };
    }
  }

  /** Queue an approved fix (once per approval) and follow it to the end. */
  private async *startFix(
    incidentId: string | null,
    input: FixInput,
    toolCallId: string,
    signal: AbortSignal | undefined,
  ): AsyncGenerator<FixProgress> {
    if (!incidentId) throw new Error('No incident is open in Ask AI.');
    const replicas = input.action === 'scale' ? input.replicas : undefined;
    const running = this.fixCommands.get(toolCallId);
    if (running) {
      const { target } = await this.loadWorkload(incidentId);
      if (!target) throw new Error('This incident has no Deployment or Docker container.');
      yield* this.followFix({ incidentId, commandId: await running, summary: input.summary }, target, replicas, signal);
      return;
    }
    let summary = input.summary;
    let target: FixTarget | undefined;
    // Stored before the first await, so two replays can't both queue the fix.
    const queued = (async () => {
      const planned = await this.planFix(incidentId, input);
      summary = planned.plan.summary;
      target = planned.target;
      return (await this.incidents.enqueueAgentFix(incidentId, planned.params)).id;
    })();
    this.fixCommands.set(toolCallId, queued);
    if (this.fixCommands.size > 1000) this.fixCommands.delete(this.fixCommands.keys().next().value as string);
    const commandId = await queued;
    yield* this.followFix({ incidentId, commandId, summary }, target!, replicas, signal);
  }

  /**
   * Tools for the model. The read tools give the same view of OpsPilot that
   * Ask Pulse's MCP server exposes. apply_fix needs the user's approval in
   * the chat, then queues the fix for the agent like Ask Pulse does and
   * waits for the outcome.
   */
  private buildTools(tool: Awaited<ReturnType<typeof loadAiSdk>>[0]['tool'], incidentId: string | null, turn: ChatTurn) {
    return {
      apply_fix: tool({
        description: [
          'Propose one allowlisted fix for the incident open in Ask AI. Nothing runs until the user approves it on a card in the chat. Then the OpsPilot agent applies it, and this tool waits until the workload has recovered or clearly has not.',
          'Result: outcome "recovered" (solved), "not_recovered" (applied, but still failing; detail says how), "failed" (the agent could not apply it), "cancelled", or "unknown" (no answer in time).',
          'Docker containers: restart, or set_image (recreate with another image).',
          'Kubernetes deployments: restart, scale, set_memory (limit and request) or set_image.',
          'Always give concrete values that differ from the current ones. Call get_workload first to see them and the images used before.',
        ].join(' '),
        inputSchema: fixInputSchema,
        // Also enforced by toolApproval in chat(); kept here so the tool never runs unapproved.
        needsApproval: true,
        execute: (input, { toolCallId, abortSignal }) => this.runFix(incidentId, input, toolCallId, abortSignal, turn),
      }),
      get_workload: tool({
        description:
          'Current state of the workload behind the open incident: deployed image, memory limit and replicas, its pods or container from the latest agent heartbeat, the images it used before (newest first, with whether they failed to pull), and recent fixes. The incident itself is a snapshot from when it happened; this is now.',
        inputSchema: z.object({}),
        execute: async () => {
          if (!incidentId) throw new Error('No incident is open in Ask AI.');
          const { incident, target, prefill, live, history } = await this.loadWorkload(incidentId);
          if (!target) return 'This incident has no Deployment or Docker container.';
          const [inventory, fixes] = await Promise.all([
            this.readInventory(incident.agentId, target),
            this.incidents.listFixCommandsForIncident(incidentId),
          ]);
          return clip({
            target,
            configuration: {
              source: live ? 'live cluster' : 'incident snapshot (may be outdated)',
              container: prefill.container,
              image: prefill.currentImage,
              memoryLimit: prefill.memoryLimit,
              replicas: prefill.desiredReplicas,
            },
            agentStatus: inventory.agentStatus,
            reportedAt: inventory.at,
            running: inventory.items,
            imagesUsedBefore: history.filter((h) => h.image !== prefill.currentImage),
            recentFixes: fixes.map((f) => ({
              type: f.type,
              params: f.params,
              status: f.status,
              error: f.error,
              completedAt: f.completedAt,
            })),
          });
        },
      }),
      get_incident: tool({
        description:
          'Get one incident by id: type, severity, message, reason, resource, suggested fix, metadata and the evidence snapshot (logs/state) captured by the agent.',
        inputSchema: z.object({ incidentId: z.string().describe('Incident id') }),
        execute: async ({ incidentId }) => clip(compactIncident(await this.incidents.getById(incidentId), true)),
      }),
      list_incidents: tool({
        description: 'List the most recent incidents reported by OpsPilot agents (newest first).',
        inputSchema: z.object({ limit: z.number().int().min(1).max(50).optional().describe('Default 20') }),
        execute: async ({ limit }) => clip((await this.incidents.list(limit ?? 20)).map((i) => compactIncident(i, false))),
      }),
      list_agents: tool({
        description: 'List registered OpsPilot agents with status (online/offline/revoked), host, cluster and last heartbeat.',
        inputSchema: z.object({}),
        execute: async () =>
          clip(
            (await this.agents.listAgents()).map((a) => ({
              id: a.id,
              hostname: a.hostname,
              clusterName: a.clusterName,
              environment: a.environment,
              status: a.status,
              version: a.version,
              lastHeartbeatAt: a.lastHeartbeatAt,
            })),
          ),
      }),
      get_agent_live: tool({
        description:
          'Live inventory from an agent\'s last heartbeat: Kubernetes pods and/or Docker containers with their current state.',
        inputSchema: z.object({ agentId: z.string().describe('Agent id') }),
        execute: async ({ agentId }) => {
          const a = await this.agents.getAgent(agentId);
          return clip({
            id: a.id,
            hostname: a.hostname,
            status: a.status,
            podInventoryAt: a.podInventoryAt,
            podInventory: a.podInventory,
            containerInventoryAt: a.containerInventoryAt,
            containerInventory: a.containerInventory,
          });
        },
      }),
      get_fix_status: tool({
        description: 'Fix commands queued for an incident and whether the agent claimed, applied or failed them. "succeeded" only means the change was made, not that the workload recovered: use get_workload for that.',
        inputSchema: z.object({ incidentId: z.string().describe('Incident id') }),
        execute: async ({ incidentId }) => clip(await this.incidents.listFixCommandsForIncident(incidentId)),
      }),
    };
  }
}

/** Fixes since the user's last message that ran but did not solve the problem. */
function countFailedFixes(messages: UIMessage[]): number {
  const lastUser = messages.map((m) => m.role).lastIndexOf('user');
  return messages
    .slice(lastUser + 1)
    .flatMap((m) => m.parts)
    .filter((p) => {
      const output = (p as { type: string; output?: Partial<FixProgress> }).output;
      return p.type === 'tool-apply_fix' && (output?.outcome === 'not_recovered' || output?.outcome === 'failed');
    }).length;
}

function systemPrompt(incident: IncidentRow | null): string {
  const focus = incident
    ? `The user opened Ask AI on this incident (id ${incident.id}):\n${JSON.stringify(compactIncident(incident, false), null, 2)}\nBefore diagnosing, call get_incident for the full evidence snapshot and get_workload for how the workload looks now.`
    : 'No specific incident is selected.';
  return [
    'You are Ask AI, the incident assistant in the OpsPilot dashboard.',
    'OpsPilot agents watch Kubernetes clusters and Docker hosts and report incidents such as crash loops, OOM kills, failed health checks and image pull errors.',
    'Use the tools to look at real data before answering; never invent pod names, logs, versions or numbers.',
    'Your job is to get the open incident solved, not only explained. Work in a loop: look at the evidence, propose one fix with apply_fix, read its outcome, and go on until the workload has recovered.',
    'apply_fix shows the user an approval card, and nothing runs unless they approve. The card is the question: when the user wants it fixed and the evidence supports a fix, call apply_fix directly, with one line on why. Do not ask in text whether you should. If the user only asks what happened, explain first and offer the fix. Docker containers support restart and set_image; Kubernetes deployments also support set_memory and scale. Anything else (config, secrets, code) you explain but cannot apply.',
    'Pick the fix the evidence supports. A restart only helps a one-off failure (an OOM kill, a single exit, a hung health check). If the container fails the same way on every start (a restart loop, or the same boot error such as a missing module or bad config baked into the image), a restart will not help: propose set_image instead. If the user still asks for a restart, you may propose it, but warn that it will likely fail again.',
    'For set_image, never guess a tag and never reuse the image that is failing. Use an image from imagesUsedBefore in get_workload that did not fail to pull (normally the most recent one), and say that it is a rollback. Ask the user for an image only if there is none.',
    'After apply_fix returns: "recovered" means it is solved, so say what fixed it and stop. "not_recovered" means the change was made but did not solve it: follow its "next" field and propose a different fix right away with apply_fix, not as an offer in text. "failed" means nothing was changed: explain the error and propose something that avoids it. "unknown" means you cannot tell yet: check get_workload and report what it shows. Never call an incident solved unless apply_fix returned "recovered" or get_workload shows the workload healthy. After three fixes that did not help, stop and explain what a person should look at.',
    'If the user denies a fix, do not propose it again unless they ask. Ask what they would prefer, or suggest an alternative.',
    'Be concise and practical. Use short Markdown: a one-line diagnosis, the evidence, then numbered next steps. Put commands in code blocks.',
    focus,
  ].join('\n\n');
}

function compactIncident(i: Record<string, any>, withEvidence: boolean) {
  return {
    id: i.id,
    type: i.type,
    severity: i.severity,
    title: i.title,
    message: i.message,
    reason: i.reason,
    namespace: i.namespace,
    resource: i.resource,
    occurredAt: i.occurredAt,
    suggestedFix: i.suggestedFix,
    agent: i.agent ? { id: i.agent.id, hostname: i.agent.hostname, clusterName: i.agent.clusterName } : undefined,
    ...(withEvidence ? { metadata: i.metadata, snapshot: i.snapshot } : {}),
  };
}

/** JSON for the model, trimmed so one tool call can't blow up the context. */
function clip(value: unknown): string {
  const text = JSON.stringify(value, null, 1) ?? 'null';
  return text.length > TOOL_OUTPUT_LIMIT ? `${text.slice(0, TOOL_OUTPUT_LIMIT)}\n…(truncated)` : text;
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

/** Message shown in the chat when the model call fails. */
function friendlyError(error: unknown): string {
  const e = error as { statusCode?: number; message?: string; name?: string };
  const status = e?.statusCode;
  if (status === 401) return 'OpenAI rejected the API key (401). Check it in Ask AI settings.';
  if (status === 403) return 'This OpenAI key is not allowed to use that model (403). Pick another model in Ask AI settings.';
  if (status === 404) return 'OpenAI does not know that model (404). Check the model id in Ask AI settings.';
  if (status === 429) return 'OpenAI rate limit or quota reached (429). Check your OpenAI plan and billing, then try again.';
  if (e?.name === 'AbortError' || e?.name === 'TimeoutError') return 'The request to OpenAI timed out.';
  if (/approval signature/i.test(e?.message ?? '')) {
    return 'This fix approval could not be verified, so nothing was run. Ask Ask AI to propose the fix again.';
  }
  const msg = describeError(error);
  return msg ? `Ask AI could not reach OpenAI: ${msg.slice(0, 300)}` : 'Ask AI could not reach OpenAI.';
}
