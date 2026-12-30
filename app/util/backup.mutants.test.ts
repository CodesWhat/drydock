import { describe, expect, test, vi } from 'vitest';
import { DOCKER_READ_TIMEOUT_MS } from '../triggers/providers/docker/docker-read-deadline.js';
import {
  RollbackDigestRequiredError,
  requirePreviousRollbackImage,
  resolveRollbackImageReference,
} from './backup.js';

// Fake digests and image ids, assembled at runtime.
const digest = ['sha256', 'a'.repeat(64)].join(':');
const imageId = ['sha256', 'b'.repeat(64)].join(':');

const backup = { imageName: 'library/nginx', imageTag: '1.25', imageDigest: undefined };

function makeLog() {
  return { info: vi.fn(), warn: vi.fn() };
}

function dockerWithLocalId(id: string | undefined) {
  return { getImage: vi.fn(() => ({ inspect: vi.fn().mockResolvedValue({ Id: id }) })) };
}

describe('resolveRollbackImageReference identity binding', () => {
  test('a bound identity that starts with the separator still yields its digest', async () => {
    const trigger = {
      bindPulledImageIdentity: vi.fn().mockResolvedValue({ imageIdentity: `@${digest}` }),
    };

    const reference = await resolveRollbackImageReference(
      trigger,
      dockerWithLocalId(undefined),
      { image: { id: imageId } },
      backup,
      makeLog(),
    );

    expect(reference).toBe(`library/nginx:1.25@${digest}`);
  });

  test('a bound identity without a separator falls back to the tag and warns', async () => {
    const trigger = {
      bindPulledImageIdentity: vi.fn().mockResolvedValue({ imageIdentity: 'library/nginx' }),
    };
    const log = makeLog();

    const reference = await resolveRollbackImageReference(
      trigger,
      dockerWithLocalId(undefined),
      { image: { id: imageId } },
      backup,
      log,
    );

    expect(reference).toBe('library/nginx:1.25');
    expect(log.warn).toHaveBeenCalledWith(
      'No digest could be established for the rollback of library/nginx:1.25; rolling back to the mutable tag',
    );
  });

  test('a missing container does not stop the digest from being bound', async () => {
    const trigger = {
      bindPulledImageIdentity: vi
        .fn()
        .mockResolvedValue({ imageIdentity: `library/nginx@${digest}` }),
    };

    const reference = await resolveRollbackImageReference(
      trigger,
      dockerWithLocalId(imageId),
      undefined,
      backup,
      makeLog(),
    );

    expect(reference).toBe(`library/nginx:1.25@${digest}`);
    expect(trigger.bindPulledImageIdentity).toHaveBeenCalledTimes(1);
  });
});

describe('resolveRollbackImageReference local tag check', () => {
  test('the local image id is trimmed before it is compared to the running image id', async () => {
    const trigger = {
      bindPulledImageIdentity: vi.fn(),
      getRollbackIdentityBindingPolicy: vi.fn().mockReturnValue('required'),
    };

    await expect(
      resolveRollbackImageReference(
        trigger,
        dockerWithLocalId(`  ${imageId}\n`),
        { image: { id: imageId } },
        backup,
        makeLog(),
      ),
    ).rejects.toBeInstanceOf(RollbackDigestRequiredError);
    expect(trigger.bindPulledImageIdentity).not.toHaveBeenCalled();
  });

  test('a local tag that points at the running image warns and keeps the mutable tag when not required', async () => {
    const trigger = {
      bindPulledImageIdentity: vi.fn(),
      getRollbackIdentityBindingPolicy: vi.fn().mockReturnValue('optional'),
    };
    const log = makeLog();

    const reference = await resolveRollbackImageReference(
      trigger,
      dockerWithLocalId(` ${imageId} `),
      { image: { id: imageId } },
      backup,
      log,
    );

    expect(reference).toBe('library/nginx:1.25');
    expect(log.warn).toHaveBeenCalledWith(
      'The local library/nginx:1.25 tag now points at the running image; no digest for the backup of library/nginx:1.25; rolling back to the mutable tag',
    );
    expect(trigger.bindPulledImageIdentity).not.toHaveBeenCalled();
  });
});

test('refuses to verify a previous image when its inspection times out', async () => {
  vi.useFakeTimers();
  try {
    const inspection = Promise.withResolvers<never>();
    const dockerApi = { getImage: () => ({ inspect: () => inspection.promise }) };
    const result = requirePreviousRollbackImage(dockerApi, 'library/nginx:1.25', imageId, digest);
    const rejection = expect(result).rejects.toThrow(
      'Inspect of image library/nginx:1.25 did not answer',
    );
    await vi.advanceTimersByTimeAsync(DOCKER_READ_TIMEOUT_MS);
    await rejection;
  } finally {
    vi.useRealTimers();
  }
});
