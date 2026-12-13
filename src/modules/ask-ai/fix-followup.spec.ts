import {
  imageHistory,
  judgeWorkload,
  nextAfterFix,
  noChangeReason,
  RecoveryCheck,
  workloadItems,
  type WorkloadItem,
} from './fix-followup';

const pod = (name: string, status: string, ready: string, restarts = 0): WorkloadItem => ({
  name,
  namespace: 'demo',
  status,
  ready,
  restarts,
});
const OLD = 'shop-7f48cf675-ssm72';
const NEW = 'shop-6f6cd69d45-hrhzn';

describe('workloadItems', () => {
  it('keeps only pods of that deployment and namespace', () => {
    const inventory = [
      pod(OLD, 'Running', '1/1'),
      pod('shop-api-7f48cf675-ssm72', 'Running', '1/1'),
      { ...pod(NEW, 'Running', '1/1'), namespace: 'other' },
    ];
    const target = { kind: 'deployment', namespace: 'demo', name: 'shop' } as const;
    expect(workloadItems(inventory, target).map((i) => i.name)).toEqual([OLD]);
    expect(workloadItems(null, target)).toEqual([]);
  });
});

describe('judgeWorkload', () => {
  it('is failing while a new pod cannot start, even if the old pod still runs', () => {
    const v = judgeWorkload([pod(OLD, 'Running', '1/1'), pod(NEW, 'ImagePullBackOff', '0/1')]);
    expect(v.state).toBe('failing');
    expect(v.detail).toContain('ImagePullBackOff');
  });

  it('ignores terminating pods', () => {
    expect(judgeWorkload([pod(OLD, 'Running', '1/1'), pod(NEW, 'Terminating', '0/1')]).state).toBe('healthy');
  });

  it('waits for readiness and for the expected pod count', () => {
    expect(judgeWorkload([pod(NEW, 'Running', '0/1')]).state).toBe('starting');
    expect(judgeWorkload([pod(NEW, 'Running', '1/1')], 2).state).toBe('starting');
    expect(judgeWorkload([], 0).state).toBe('healthy');
    expect(judgeWorkload([]).state).toBe('starting');
  });

  it('judges Docker containers by status and health', () => {
    const c = (status: string, health?: string) => [{ name: 'redis', status, health, restarts: 0 }];
    expect(judgeWorkload(c('running')).state).toBe('healthy');
    expect(judgeWorkload(c('healthy', 'healthy')).state).toBe('healthy');
    expect(judgeWorkload(c('unhealthy', 'unhealthy')).state).toBe('failing');
    expect(judgeWorkload(c('exited')).state).toBe('failing');
    expect(judgeWorkload(c('starting', 'starting')).state).toBe('starting');
  });
});

describe('RecoveryCheck', () => {
  it('needs several healthy inventories in a row', () => {
    const check = new RecoveryCheck();
    expect(check.add([pod(OLD, 'Running', '1/1'), pod(NEW, 'ImagePullBackOff', '0/1')])).toBeNull();
    expect(check.add([pod(OLD, 'Running', '1/1')])).toBeNull();
    expect(check.add([pod(OLD, 'Running', '1/1')])).toBeNull();
    expect(check.add([pod(OLD, 'Running', '1/1')])).toBe('recovered');
  });

  it('reports a fix that did not help', () => {
    const check = new RecoveryCheck();
    const broken = [pod(NEW, 'ImagePullBackOff', '0/1')];
    check.add(broken);
    check.add(broken);
    expect(check.add(broken)).toBe('not_recovered');
  });

  it('is not fooled by a crash-looping pod that is briefly ready', () => {
    const check = new RecoveryCheck();
    check.add([pod(NEW, 'Running', '1/1', 1)]);
    check.add([pod(NEW, 'Running', '1/1', 2)]);
    check.add([pod(NEW, 'Running', '1/1', 3)]);
    expect(check.add([pod(NEW, 'Running', '1/1', 4)])).toBe('not_recovered');
  });

  it('says unknown when nothing was reported in time', () => {
    expect(new RecoveryCheck().timeout()).toBe('unknown');
    const check = new RecoveryCheck();
    check.add([pod(NEW, 'ErrImagePull', '0/1')]);
    expect(check.timeout()).toBe('not_recovered');
  });
});

describe('imageHistory and noChangeReason', () => {
  const at = (s: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, s));
  const history = imageHistory(
    [
      { occurredAt: at(1), metadata: { images: 'app=shop:v1,sidecar=proxy:2' } },
      { occurredAt: at(3), metadata: { images: 'app=shop:nope,sidecar=proxy:2' } },
      { occurredAt: at(2), metadata: { images: 'app=shop:v1' } },
      { occurredAt: at(4), metadata: null },
    ],
    'app',
    new Set(['shop:nope']),
  );

  it('lists each image of the container once, newest first', () => {
    expect(history).toEqual([
      { image: 'shop:nope', lastRolledOutAt: at(3).toISOString(), failedToPull: true },
      { image: 'shop:v1', lastRolledOutAt: at(2).toISOString(), failedToPull: false },
    ]);
  });

  it('rejects fixes that change nothing and points at earlier images', () => {
    expect(noChangeReason({ image: 'shop:nope' }, { image: 'shop:nope' }, history)).toContain('shop:v1');
    expect(noChangeReason({ image: 'shop:nope' }, { image: 'shop:nope' })).toContain('ask the user');
    expect(noChangeReason({ memoryLimit: '256Mi' }, { memoryLimit: '256Mi' })).toContain('already 256Mi');
    expect(noChangeReason({ deployAction: 'scale', replicas: '2' }, { replicas: '2' })).toContain('already');
  });

  it('offers the newest image that can be pulled after a failed fix', () => {
    expect(nextAfterFix('shop:nope', history, false).rollback).toBe('shop:v1');
    expect(nextAfterFix('shop:v1', history, false).rollback).toBeNull();
    const stop = nextAfterFix('shop:nope', history, true);
    expect(stop.rollback).toBeNull();
    expect(stop.next).toContain('Stop proposing');
  });

  it('allows real changes and restarts', () => {
    const current = { image: 'shop:nope', memoryLimit: '256Mi', replicas: '1' };
    expect(noChangeReason({ image: 'shop:v1' }, current)).toBeNull();
    expect(noChangeReason({ memoryLimit: '512Mi' }, current)).toBeNull();
    expect(noChangeReason({ deployAction: 'restart' }, current)).toBeNull();
  });
});
