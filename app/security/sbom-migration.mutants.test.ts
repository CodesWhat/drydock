import {
  dereferenceSbomDocument,
  migrateInlineSboms,
  offloadSbomDocuments,
} from './sbom-migration.js';
import type { SbomDocumentRef } from './sbom-storage.js';

const CURRENT_DIGEST = `sha256:${'1a'.repeat(32)}`;
const UPDATE_DIGEST = `sha256:${'2b'.repeat(32)}`;

function createStorage() {
  const writeDocument = vi.fn(
    async (options: { format: string }): Promise<SbomDocumentRef> => ({
      key: `key-${options.format}`,
      sha256: 'ab'.repeat(32),
      bytes: 1,
    }),
  );
  const readDocument = vi.fn(async () => ({ read: true }));
  return { writeDocument, readDocument };
}

function inlineRecord(overrides: Record<string, unknown> = {}) {
  return {
    image: 'registry.example/web:current',
    documents: { 'spdx-json': { SPDXID: 'SPDXRef-1' } },
    ...overrides,
  };
}

async function migrate(container: Record<string, unknown>) {
  const storage = createStorage();
  const persist = vi.fn();
  const report = await migrateInlineSboms({ containers: [container], storage, persist });
  return { storage, persist, report };
}

describe('inline document detection', () => {
  test('does not offload a record whose documents value is a string', async () => {
    const storage = createStorage();
    const sbom = { image: 'registry.example/web:current', documents: 'not-a-map' } as never;
    const result = await offloadSbomDocuments({ sbom, storage });
    expect(result).toBe(sbom);
    expect(storage.writeDocument).not.toHaveBeenCalled();
  });

  test('does not migrate a record whose documents value is a string', async () => {
    const { storage, persist, report } = await migrate({
      security: { sbom: inlineRecord({ documents: 'not-a-map' }) },
    });
    expect(report).toEqual({ migratedRecords: 0, migratedDocuments: 0, failures: 0 });
    expect(storage.writeDocument).not.toHaveBeenCalled();
    expect(persist).not.toHaveBeenCalled();
  });
});

describe('image reference during migration', () => {
  test('counts a record whose image is not a string as a failure and writes nothing', async () => {
    const { storage, persist, report } = await migrate({
      security: { sbom: inlineRecord({ image: 5 }) },
    });
    expect(report).toEqual({ migratedRecords: 0, migratedDocuments: 0, failures: 1 });
    expect(storage.writeDocument).not.toHaveBeenCalled();
    expect(persist).not.toHaveBeenCalled();
  });
});

describe('subject digest resolution during migration', () => {
  test('falls back to the container digest when the record digest is empty', async () => {
    const { storage } = await migrate({
      image: { digest: { value: CURRENT_DIGEST } },
      security: { sbom: inlineRecord({ subjectDigest: '' }) },
    });
    expect(storage.writeDocument).toHaveBeenCalledWith(
      expect.objectContaining({ subjectDigest: CURRENT_DIGEST }),
    );
  });

  test('uses the update result digest for the updateSbom slot', async () => {
    const { storage } = await migrate({
      image: { digest: { value: CURRENT_DIGEST } },
      result: { digest: UPDATE_DIGEST },
      security: { updateSbom: inlineRecord() },
    });
    expect(storage.writeDocument).toHaveBeenCalledWith(
      expect.objectContaining({ subjectDigest: UPDATE_DIGEST }),
    );
  });

  test.each([
    ['no image block', { security: { sbom: inlineRecord() } }],
    ['an image without a digest', { image: {}, security: { sbom: inlineRecord() } }],
    [
      'an image digest without a value',
      { image: { digest: {} }, security: { sbom: inlineRecord() } },
    ],
    [
      'an empty image digest value',
      { image: { digest: { value: '' } }, security: { sbom: inlineRecord() } },
    ],
    ['no result block', { security: { updateSbom: inlineRecord() } }],
    [
      'an empty result digest',
      { result: { digest: '' }, security: { updateSbom: inlineRecord() } },
    ],
  ])('migrates with an undefined subject digest for %s', async (_label, container) => {
    const { storage, report } = await migrate(container);
    expect(report).toEqual({ migratedRecords: 1, migratedDocuments: 1, failures: 0 });
    expect(storage.writeDocument).toHaveBeenCalledWith(
      expect.objectContaining({ subjectDigest: undefined }),
    );
  });
});

describe('dereferenceSbomDocument without documents', () => {
  test('returns undefined for a record with neither refs nor documents', async () => {
    const storage = createStorage();
    await expect(dereferenceSbomDocument({}, 'spdx-json', storage)).resolves.toBeUndefined();
    expect(storage.readDocument).not.toHaveBeenCalled();
  });

  test('returns undefined when documents exist but lack the requested format', async () => {
    const storage = createStorage();
    await expect(
      dereferenceSbomDocument({ documents: { 'spdx-json': {} } }, 'cyclonedx-json', storage),
    ).resolves.toBeUndefined();
  });
});
