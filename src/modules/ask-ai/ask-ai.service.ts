import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import type { Response } from 'express';
import type { UIMessage } from 'ai' with { 'resolution-mode': 'import' };
import { z } from 'zod';
import { AgentsService } from '../agents/agents.service';
import { ASK_LLM_ACTIONS, resolveAskOptionParams, sanitizeLlmOptions } from '../incidents/ask-agent';
import {
  buildAgentFixPlan,
  isDockerContainerIncident,
  mergeClusterPrefill,
  resolveApplyPrefill,
  resolveDeploymentTarget,
} from '../incidents/auto-fix';
import { ClusterPrefillService } from '../incidents/cluster-prefill.service';
import { IncidentsService } from '../incidents/incidents.service';
import { AskAiSettingsService, validateKey, validateModel } from './ask-ai-settings.service';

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

@Injectable()
export class AskAiService {
  private readonly logger = new Logger(AskAiService.name);
  /**
   * Tool calls whose approved fix already ran. The browser sends the whole
   * chat each time, so without this a replayed approval would queue the same
   * fix again. In memory: a restart clears it.
   */
  private readonly ranFixCalls = new Set<string>();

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
    const tools = this.buildTools(ai.tool, incidentId);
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
    const incident = await this.incidents.getById(incidentId);
    const target = resolveDeploymentTarget(incident);
    if (!target.deployment && !isDockerContainerIncident(incident)) {
      throw new Error('This incident has no Deployment or Docker container that OpsPilot can fix.');
    }
    let prefill = resolveApplyPrefill(incident);
    if (target.deployment) {
      const live = await this.clusterPrefill.sniffDeploymentContainer(
        target.namespace,
        target.deployment,
        prefill.container || undefined,
      );
      if (live) prefill = mergeClusterPrefill(prefill, live);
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
    const plan = buildAgentFixPlan(incident, params);
    return { params, plan };
  }

  /**
   * Tools for the model. The read tools give the same view of OpsPilot that
   * Ask Pulse's MCP server exposes. apply_fix needs the user's approval in
   * the chat, then queues the fix for the agent like Ask Pulse does.
   */
  private buildTools(tool: Awaited<ReturnType<typeof loadAiSdk>>[0]['tool'], incidentId: string | null) {
    return {
      apply_fix: tool({
        description: [
          'Propose one allowlisted fix for the incident open in Ask AI. Nothing runs until the user approves it on a card in the chat; then the fix is queued for the OpsPilot agent, which applies it (the same flow as Ask Pulse).',
          'Docker containers: restart, or set_image (recreate with another image).',
          'Kubernetes deployments: restart, scale, set_memory (limit and request) or set_image.',
          'Always give concrete values. If you need one (an image tag, memory size, replica count), ask the user first.',
        ].join(' '),
        inputSchema: fixInputSchema,
        // Also enforced by toolApproval in chat(); kept here so the tool never runs unapproved.
        needsApproval: true,
        execute: async (input, { toolCallId }) => {
          if (!incidentId) throw new Error('No incident is open in Ask AI.');
          if (this.ranFixCalls.has(toolCallId)) throw new Error('This fix was already approved and run once.');
          this.ranFixCalls.add(toolCallId);
          if (this.ranFixCalls.size > 1000) this.ranFixCalls.delete(this.ranFixCalls.values().next().value as string);
          const { params, plan } = await this.planFix(incidentId, input);
          const cmd = await this.incidents.enqueueAgentFix(incidentId, params);
          return { incidentId, commandId: cmd.id, type: cmd.type, status: cmd.status, summary: plan.summary };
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
        description: 'Fix commands queued for an incident (via Ask Pulse) and whether the agent claimed, applied or failed them.',
        inputSchema: z.object({ incidentId: z.string().describe('Incident id') }),
        execute: async ({ incidentId }) => clip(await this.incidents.listFixCommandsForIncident(incidentId)),
      }),
    };
  }
}

function systemPrompt(incident: IncidentRow | null): string {
  const focus = incident
    ? `The user opened Ask AI on this incident (id ${incident.id}):\n${JSON.stringify(compactIncident(incident, false), null, 2)}\nCall get_incident for the full evidence snapshot before diagnosing.`
    : 'No specific incident is selected.';
  return [
    'You are Ask AI, the incident assistant in the OpsPilot dashboard.',
    'OpsPilot agents watch Kubernetes clusters and Docker hosts and report incidents such as crash loops, OOM kills, failed health checks and image pull errors.',
    'Use the tools to look at real data before answering; never invent pod names, logs, versions or numbers.',
    'You can fix the open incident with the apply_fix tool, but only with the user\'s approval: calling it shows the user an approval card, and nothing runs unless they approve. Propose one fix at a time, after you have looked at the evidence, and say in one line why. Docker containers support restart and set_image; Kubernetes deployments also support set_memory and scale. Anything else (config, secrets, code) you explain but cannot apply.',
    'Pick the fix the evidence supports. A restart only helps a one-off failure (an OOM kill, a single exit, a hung health check). If the container fails the same way on every start (a restart loop, or the same boot error such as a missing module or bad config baked into the image), a restart will not help: say so, and propose set_image instead, asking the user which image tag to use (rolling back to the previous working version is a sensible suggestion). If the user still asks for a restart, you may propose it, but warn that it will likely fail again.',
    'If the user denies a fix, do not propose it again unless they ask. When a fix is queued, say the agent will apply it and that the card shows its live status; use get_fix_status to check it later. Never claim a fix worked before get_fix_status shows it succeeded.',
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
  if (/already approved and run once/.test(e?.message ?? '')) return e.message as string;
  const msg = describeError(error);
  return msg ? `Ask AI could not reach OpenAI: ${msg.slice(0, 300)}` : 'Ask AI could not reach OpenAI.';
}
