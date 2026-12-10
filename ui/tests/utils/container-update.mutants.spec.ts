import {
  runContainerUpdateRequest,
  shouldRenderStandaloneQueuedUpdateAsUpdating,
} from '@/utils/container-update';

type Op = {
  status: string;
  updatedAt?: unknown;
  batchId?: string;
  queuePosition?: number;
  queueTotal?: number;
};

type Args = Parameters<typeof shouldRenderStandaloneQueuedUpdateAsUpdating>[0];

// `operation` is the target's own snapshot, `ops` is what the operations store resolves per
// container id. They are separate inputs in production, so the fixtures can set them apart.
function render(args: {
  targetId?: string;
  operation?: Op;
  ops: Record<string, Op | undefined>;
  hasExternalActiveHead?: boolean;
}): boolean {
  return shouldRenderStandaloneQueuedUpdateAsUpdating({
    containers: Object.keys(args.ops).map((id) => ({ id })),
    operation: args.operation as Args['operation'],
    targetId: args.targetId,
    hasExternalActiveHead: args.hasExternalActiveHead,
    resolveOperation: (container) => args.ops[container.id] as ReturnType<Args['resolveOperation']>,
  });
}

const queued = (extra: Partial<Op> = {}): Op => ({ status: 'queued', ...extra });

describe('container-update persisted queue sequence', () => {
  // A queued operation only counts as part of a batch when it has a batchId and a queue position
  // and total that are positive safe integers with position <= total. Anything else is standalone
  // and renders as updating when nothing else is ahead of it.
  const standaloneCases: Array<[string, Partial<Op>]> = [
    ['queuePosition 0', { batchId: 'b1', queuePosition: 0, queueTotal: 2 }],
    ['negative queuePosition', { batchId: 'b1', queuePosition: -1, queueTotal: 2 }],
    ['fractional queuePosition', { batchId: 'b1', queuePosition: 1.5, queueTotal: 2 }],
    ['missing queuePosition', { batchId: 'b1', queueTotal: 2 }],
    ['queueTotal 0', { batchId: 'b1', queuePosition: 1, queueTotal: 0 }],
    ['negative queueTotal', { batchId: 'b1', queuePosition: 1, queueTotal: -1 }],
    ['fractional queueTotal', { batchId: 'b1', queuePosition: 1, queueTotal: 2.5 }],
    ['missing queueTotal', { batchId: 'b1', queuePosition: 1 }],
    ['queuePosition 0 with negative total', { batchId: 'b1', queuePosition: 0, queueTotal: -2 }],
    ['position past total', { batchId: 'b1', queuePosition: 3, queueTotal: 2 }],
    ['no batchId', { queuePosition: 1, queueTotal: 2 }],
  ];

  it.each(standaloneCases)('treats a queued operation with %s as standalone', (_name, extra) => {
    const operation = queued(extra);
    expect(render({ targetId: 't', operation, ops: { t: operation } })).toBe(true);
  });

  it('treats a queued operation with a valid batch sequence as batched, not standalone', () => {
    const operation = queued({ batchId: 'b1', queuePosition: 1, queueTotal: 2 });
    expect(render({ targetId: 't', operation, ops: { t: operation } })).toBe(false);
  });

  it('accepts the last position in a batch (position equals total)', () => {
    const operation = queued({ batchId: 'b1', queuePosition: 2, queueTotal: 2 });
    expect(render({ targetId: 't', operation, ops: { t: operation } })).toBe(false);
  });

  it('accepts a single-item batch (1 of 1)', () => {
    const operation = queued({ batchId: 'b1', queuePosition: 1, queueTotal: 1 });
    expect(render({ targetId: 't', operation, ops: { t: operation } })).toBe(false);
  });

  it('does not render a non-queued operation as updating', () => {
    expect(
      render({ targetId: 't', operation: { status: 'in-progress' }, ops: { t: undefined } }),
    ).toBe(false);
    expect(render({ targetId: 't', operation: undefined, ops: { t: undefined } })).toBe(false);
  });

  it('does not yield to another container batch that is invalid (position past total)', () => {
    expect(
      render({
        targetId: 't',
        operation: queued(),
        ops: {
          t: queued(),
          other: queued({ batchId: 'b1', queuePosition: 3, queueTotal: 2 }),
        },
      }),
    ).toBe(true);
  });
});

describe('container-update persisted batch heads', () => {
  const batchOp = (position: number, total = 3): Op =>
    queued({ batchId: 'b1', queuePosition: position, queueTotal: total });

  it('ignores finished operations that still carry a valid batch sequence', () => {
    for (const status of ['succeeded', 'failed', 'rolled-back', 'expired', 'skipped-dependency']) {
      expect(
        render({
          targetId: 't',
          operation: queued(),
          ops: { t: queued(), done: { ...batchOp(1), status } },
        }),
      ).toBe(true);
    }
  });

  it('yields to a queued batch head that belongs to another container', () => {
    expect(
      render({
        targetId: 't',
        operation: queued(),
        ops: { t: queued(), other: batchOp(1) },
      }),
    ).toBe(false);
  });

  it('does not treat a queued operation with a batch sequence but no batchId as a head', () => {
    expect(
      render({
        targetId: 't',
        operation: queued(),
        ops: { t: queued(), other: queued({ queuePosition: 1, queueTotal: 2 }) },
      }),
    ).toBe(true);
  });

  it('keeps the lowest queue position as the batch head when it comes last', () => {
    // The target resolves to position 1 of the batch, so it is the head even though the
    // position 2 operation is listed first. No other container is ahead of it.
    expect(
      render({
        targetId: 't',
        operation: queued(),
        ops: { other: batchOp(2), t: batchOp(1) },
      }),
    ).toBe(true);
  });

  it('keeps the lowest queue position as the batch head when it comes first', () => {
    expect(
      render({
        targetId: 't',
        operation: queued(),
        ops: { t: batchOp(1), other: batchOp(2) },
      }),
    ).toBe(true);
  });

  it('keeps the first container as head when two batch positions are equal', () => {
    expect(
      render({
        targetId: 't',
        operation: queued(),
        ops: { t: batchOp(1, 2), other: batchOp(1, 2) },
      }),
    ).toBe(true);
    expect(
      render({
        targetId: 't',
        operation: queued(),
        ops: { other: batchOp(1, 2), t: batchOp(1, 2) },
      }),
    ).toBe(false);
  });

  it('lets the target be the only batch head without yielding to itself', () => {
    expect(
      render({
        targetId: 't',
        operation: queued(),
        ops: { t: batchOp(1) },
      }),
    ).toBe(true);
  });

  it('keeps separate batches apart when picking heads', () => {
    expect(
      render({
        targetId: 't',
        operation: queued(),
        ops: {
          t: batchOp(1),
          other: queued({ batchId: 'b2', queuePosition: 1, queueTotal: 2 }),
        },
      }),
    ).toBe(false);
  });
});

describe('container-update active predecessors', () => {
  it('does not count the target container itself as an active predecessor', () => {
    expect(
      render({
        targetId: 't',
        operation: queued(),
        ops: { t: { status: 'in-progress' } },
      }),
    ).toBe(true);
  });

  it('yields to an in-progress operation on another container', () => {
    expect(
      render({
        targetId: 't',
        operation: queued(),
        ops: { t: queued(), other: { status: 'in-progress' } },
      }),
    ).toBe(false);
  });

  it('yields to an external active head', () => {
    expect(
      render({
        targetId: 't',
        operation: queued(),
        ops: { t: queued() },
        hasExternalActiveHead: true,
      }),
    ).toBe(false);
  });
});

describe('container-update standalone queue ordering', () => {
  it('ignores non-standalone operations when picking the oldest standalone head', () => {
    expect(
      render({
        targetId: 't',
        operation: queued({ updatedAt: '2026-04-02T00:00:00.000Z' }),
        ops: {
          t: queued({ updatedAt: '2026-04-02T00:00:00.000Z' }),
          done: { status: 'succeeded', updatedAt: '2026-04-01T00:00:00.000Z' },
          missing: undefined,
        },
      }),
    ).toBe(true);
  });

  it('yields to an older standalone queued operation', () => {
    expect(
      render({
        targetId: 't',
        operation: queued({ updatedAt: '2026-04-02T00:00:00.000Z' }),
        ops: {
          t: queued({ updatedAt: '2026-04-02T00:00:00.000Z' }),
          older: queued({ updatedAt: '2026-04-01T00:00:00.000Z' }),
        },
      }),
    ).toBe(false);
  });

  it('wins over a newer standalone queued operation', () => {
    expect(
      render({
        targetId: 't',
        operation: queued({ updatedAt: '2026-04-01T00:00:00.000Z' }),
        ops: {
          older: queued({ updatedAt: '2026-04-02T00:00:00.000Z' }),
          t: queued({ updatedAt: '2026-04-01T00:00:00.000Z' }),
        },
      }),
    ).toBe(true);
  });

  it('keeps the first container as head when two timestamps are equal', () => {
    const ts = '2026-04-01T00:00:00.000Z';
    expect(
      render({
        targetId: 't',
        operation: queued({ updatedAt: ts }),
        ops: { t: queued({ updatedAt: ts }), other: queued({ updatedAt: ts }) },
      }),
    ).toBe(true);
    expect(
      render({
        targetId: 't',
        operation: queued({ updatedAt: ts }),
        ops: { other: queued({ updatedAt: ts }), t: queued({ updatedAt: ts }) },
      }),
    ).toBe(false);
  });

  it('does not elect a head when no standalone operation has a usable timestamp', () => {
    // Unparseable timestamps sort as +Infinity, which never beats the initial head, so the first
    // listed container must not win by tie.
    expect(
      render({
        targetId: 't',
        operation: queued({ updatedAt: 'not-a-date' }),
        ops: { other: queued({ updatedAt: 'not-a-date' }), t: queued({ updatedAt: 'not-a-date' }) },
      }),
    ).toBe(true);
    expect(
      render({
        targetId: 't',
        operation: queued(),
        ops: { other: queued(), t: queued() },
      }),
    ).toBe(true);
  });

  it('treats a non-string updatedAt as unknown rather than coercing it', () => {
    // Date.parse(2024) coerces to the year 2024, which would beat the later ISO timestamp.
    expect(
      render({
        targetId: 't',
        operation: queued({ updatedAt: 2024 }),
        ops: {
          t: queued({ updatedAt: 2024 }),
          other: queued({ updatedAt: '2026-04-01T00:00:00.000Z' }),
        },
      }),
    ).toBe(false);
  });
});

describe('runContainerUpdateRequest without optional callbacks', () => {
  it('resolves accepted when no onAccepted callback is given', async () => {
    await expect(runContainerUpdateRequest({ request: async () => undefined })).resolves.toBe(
      'accepted',
    );
  });

  it('resolves stale when no onStale callback is given', async () => {
    await expect(
      runContainerUpdateRequest({
        request: async () => {
          throw new Error('stale');
        },
        isStaleError: () => true,
      }),
    ).resolves.toBe('stale');
  });

  it('rethrows when no isStaleError predicate is given', async () => {
    await expect(
      runContainerUpdateRequest({
        request: async () => {
          throw new Error('boom');
        },
      }),
    ).rejects.toThrow('boom');
  });
});
