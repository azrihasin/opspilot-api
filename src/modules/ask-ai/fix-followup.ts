/**
 * Did an applied fix actually solve the problem?
 *
 * The agent reports a fix command as "succeeded" once Kubernetes or Docker
 * accepts the change, which says nothing about the workload recovering. These
 * helpers judge recovery from the inventory the agent sends with every
 * heartbeat, so they work for any cluster or Docker host, not just the lab.
 */

import { inferDeploymentFromPodName } from '../incidents/pod-history';

export type FixTarget =
  | { kind: 'deployment'; namespace: string; name: string }
  | { kind: 'container'; name: string };

/** A pod or Docker container as listed in the agent's inventory. */
export type WorkloadItem = {
  name: string;
  namespace?: string;
  status: string;
  ready?: string;
  health?: string;
  restarts: number;
};

export type WorkloadVerdict = {
  state: 'healthy' | 'starting' | 'failing';
  detail: string;
};

/**
 * - recovered: the workload stayed healthy after the fix
 * - not_recovered: the fix was applied, but the workload still fails
 * - failed: the agent could not apply the fix
 * - cancelled: a newer fix replaced it
 * - unknown: no answer in time (agent offline, or still starting)
 */
export type FixOutcome = 'recovered' | 'not_recovered' | 'failed' | 'cancelled' | 'unknown';

/** Pod and container states that don't recover without another change. */
const BROKEN =
  /ErrImagePull|ImagePullBackOff|InvalidImageName|ErrImageNeverPull|CrashLoopBackOff|CreateContainer(Config)?Error|RunContainerError|OOMKilled|Error|unhealthy|exited|dead|restarting/i;

/** Inventories (one per heartbeat, ~10 s) that must agree before we decide. */
export const HEALTHY_STREAK = 3;
export const FAILING_STREAK = 3;

/** The items in an agent's inventory that belong to the workload being fixed. */
export function workloadItems(inventory: unknown, target: FixTarget): WorkloadItem[] {
  if (!Array.isArray(inventory)) return [];
  return (inventory as WorkloadItem[]).filter((i) => {
    if (!i?.name) return false;
    if (target.kind === 'container') return i.name === target.name;
    return i.namespace === target.namespace && inferDeploymentFromPodName(i.name) === target.name;
  });
}

function describeItem(i: WorkloadItem): string {
  return [
    i.name,
    i.status,
    i.ready ? `${i.ready} ready` : '',
    i.restarts ? `${i.restarts} restart${i.restarts === 1 ? '' : 's'}` : '',
  ]
    .filter(Boolean)
    .join(', ');
}

/** Judge one inventory. `replicas` is the expected pod count, when known. */
export function judgeWorkload(items: WorkloadItem[], replicas?: number): WorkloadVerdict {
  // Pods on their way out don't count either way.
  const active = items.filter((i) => i.status !== 'Terminating');
  const detail = active.map(describeItem).join('; ');

  if (active.length === 0) {
    return replicas === 0
      ? { state: 'healthy', detail: 'Scaled to 0, no pods running' }
      : { state: 'starting', detail: 'No pods or containers reported yet' };
  }
  const broken = active.filter((i) => BROKEN.test(i.status) || i.health === 'unhealthy');
  if (broken.length) return { state: 'failing', detail: broken.map(describeItem).join('; ') };

  const ready = active.every((i) => {
    if (i.ready !== undefined) {
      const [up, total] = i.ready.split('/').map(Number);
      return total > 0 && up === total && i.status === 'Running';
    }
    return /^(running|healthy)$/i.test(i.status);
  });
  if (!ready || (replicas !== undefined && active.length !== replicas)) {
    return { state: 'starting', detail };
  }
  return { state: 'healthy', detail };
}

/**
 * Feeds on successive inventories taken after the fix and decides once enough
 * of them agree. One look is not enough: a crash-looping pod is briefly
 * "Running 1/1" between crashes, and the old broken pod lingers for a moment
 * after a good fix.
 */
export class RecoveryCheck {
  private healthy = 0;
  private failing = 0;
  private sawFailure = false;
  private readonly restarts = new Map<string, number>();
  last: WorkloadVerdict = { state: 'starting', detail: 'Waiting for the next agent heartbeat' };

  constructor(private readonly replicas?: number) {}

  /** Returns the outcome once it is clear, otherwise null. */
  add(items: WorkloadItem[]): 'recovered' | 'not_recovered' | null {
    let verdict = judgeWorkload(items, this.replicas);
    const crashed = items.filter((i) => {
      const before = this.restarts.get(i.name);
      this.restarts.set(i.name, i.restarts);
      return before !== undefined && i.restarts > before;
    });
    if (crashed.length && verdict.state === 'healthy') {
      verdict = { state: 'failing', detail: `Restarted again: ${crashed.map(describeItem).join('; ')}` };
    }
    this.last = verdict;
    this.healthy = verdict.state === 'healthy' ? this.healthy + 1 : 0;
    // "starting" between two failures is the same failure (e.g. pull, back off, pull).
    if (verdict.state === 'failing') this.failing += 1;
    else if (verdict.state === 'healthy') this.failing = 0;
    this.sawFailure ||= verdict.state === 'failing';

    if (this.healthy >= HEALTHY_STREAK) return 'recovered';
    if (this.failing >= FAILING_STREAK) return 'not_recovered';
    return null;
  }

  /** What to conclude when time runs out. */
  timeout(): 'not_recovered' | 'unknown' {
    return this.sawFailure && this.last.state !== 'healthy' ? 'not_recovered' : 'unknown';
  }
}

export type ImageUse = { image: string; lastRolledOutAt: string; failedToPull: boolean };

/**
 * Images a Deployment has used, newest first, from the rollouts the agent
 * recorded. This is where a rollback target comes from: without it the model
 * can only guess a tag.
 */
export function imageHistory(
  rollouts: Array<{ occurredAt: Date; metadata: unknown }>,
  container: string,
  failedImages: ReadonlySet<string>,
): ImageUse[] {
  const seen = new Map<string, ImageUse>();
  const newestFirst = [...rollouts].sort((a, b) => b.occurredAt.getTime() - a.occurredAt.getTime());
  for (const r of newestFirst) {
    const images = (r.metadata as { images?: unknown } | null)?.images;
    if (typeof images !== 'string') continue;
    for (const entry of images.split(',')) {
      const eq = entry.indexOf('=');
      const name = entry.slice(0, eq).trim();
      const image = entry.slice(eq + 1).trim();
      if (eq <= 0 || !image || (container && name !== container) || seen.has(image)) continue;
      seen.set(image, {
        image,
        lastRolledOutAt: r.occurredAt.toISOString(),
        failedToPull: failedImages.has(image),
      });
    }
  }
  return [...seen.values()];
}

/** Why a fix would change nothing, or null when it does change something. */
export function noChangeReason(
  params: Record<string, string>,
  current: { image?: string; memoryLimit?: string; replicas?: string },
  history: ImageUse[] = [],
): string | null {
  if (params.image && params.image === current.image) {
    const others = history.filter((h) => h.image !== current.image && !h.failedToPull).map((h) => h.image);
    return [
      `${params.image} is the image already deployed, so this fix would change nothing.`,
      others.length
        ? `Images this deployment used before: ${others.slice(0, 5).join(', ')}.`
        : 'No earlier image is on record: ask the user which image to use.',
    ].join(' ');
  }
  if (params.memoryLimit && params.memoryLimit === current.memoryLimit) {
    return `The memory limit is already ${params.memoryLimit}, so this fix would change nothing.`;
  }
  if (params.deployAction === 'scale' && params.replicas === current.replicas) {
    return `The deployment is already set to ${params.replicas} replicas, so this fix would change nothing.`;
  }
  return null;
}

/**
 * What to do after a fix that did not help. `rollback` is the most recent
 * earlier image that can be pulled, or null when there is none to try.
 */
export function nextAfterFix(
  currentImage: string,
  history: ImageUse[],
  giveUp: boolean,
): { next: string; rollback: string | null } {
  if (giveUp) {
    return {
      next: 'Several fixes in a row did not help. Stop proposing fixes and explain what a person should look at.',
      rollback: null,
    };
  }
  const rollback = history.find((h) => h.image !== currentImage && !h.failedToPull)?.image ?? null;
  return {
    next: rollback
      ? `Not solved. Call apply_fix again with a different fix. Earlier image available for a rollback: ${rollback}.`
      : 'Not solved. Check get_workload, then call apply_fix with a different fix if the evidence supports one. Otherwise explain what a person should change.',
    rollback,
  };
}
