import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import {
  type ComposeEnvTagInput,
  type ComposeEnvTagRefusalCode,
  type ComposeEnvTagResult,
  defaultComposeEnvFileIo,
  extractImageTag,
  parseComposeEnvEntries,
  refuseDigestOnlyEnvTagUpdate,
  resolveComposeEnvTagUpdate,
} from './ComposeEnvTag.js';
import { getComposeInterpolationVariables } from './ComposeInterpolation.js';

const ENV_FILE = '/stack/.env';

function makeIo(files: Record<string, string>, options: { writable?: boolean } = {}) {
  return {
    readFile: vi.fn(async (filePath: string) => {
      if (!(filePath in files)) {
        throw Object.assign(new Error(`ENOENT: ${filePath}`), { code: 'ENOENT' });
      }
      return files[filePath];
    }),
    access: vi.fn(async () => {
      if (options.writable === false) {
        throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      }
    }),
  };
}

function compose(services: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return { services, ...extra };
}

function run(
  overrides: Partial<ComposeEnvTagInput> = {},
  files: Record<string, string> = { [ENV_FILE]: 'CODEX_POOLER_IMAGE_TAG=1.0.0\n' },
  options: { writable?: boolean } = {},
): Promise<ComposeEnvTagResult> {
  return resolveComposeEnvTagUpdate(
    {
      composeDocuments: [
        compose({
          app: { image: 'ghcr.io/icoretech/codex-pooler:${CODEX_POOLER_IMAGE_TAG}' },
        }),
      ],
      service: 'app',
      newTag: '1.1.0',
      envFile: ENV_FILE,
      processEnv: {},
      ...overrides,
    },
    makeIo(files, options),
  );
}

async function expectRefusal(
  result: Promise<ComposeEnvTagResult>,
  code: ComposeEnvTagRefusalCode,
  reason?: RegExp,
) {
  const outcome = await result;
  expect(outcome.ok).toBe(false);
  if (outcome.ok) {
    return;
  }
  expect(outcome.code).toBe(code);
  expect(outcome.reason.length).toBeGreaterThan(0);
  if (reason) {
    expect(outcome.reason).toMatch(reason);
  }
}

describe('resolveComposeEnvTagUpdate', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test('resolves the #1831 shape: app and migrate share a tag variable that lives in .env', async () => {
    const result = await run({
      composeDocuments: [
        compose({
          db: { image: 'postgres:16' },
          app: { image: 'ghcr.io/icoretech/codex-pooler:${CODEX_POOLER_IMAGE_TAG}' },
          migrate: {
            image: 'ghcr.io/icoretech/codex-pooler:${CODEX_POOLER_IMAGE_TAG}',
            restart: 'no',
          },
        }),
      ],
    });

    expect(result).toEqual({
      ok: true,
      envFile: ENV_FILE,
      variable: 'CODEX_POOLER_IMAGE_TAG',
      currentValue: '1.0.0',
      nextValue: '1.1.0',
      services: ['app', 'migrate'],
      fingerprint: createHash('sha256').update('CODEX_POOLER_IMAGE_TAG=1.0.0\n').digest('hex'),
    });
  });

  test('fingerprints the exact env file text, so any other change moves it', async () => {
    const first = await run({}, { [ENV_FILE]: 'CODEX_POOLER_IMAGE_TAG=1.0.0\n' });
    const same = await run({}, { [ENV_FILE]: 'CODEX_POOLER_IMAGE_TAG=1.0.0\n' });
    const edited = await run({}, { [ENV_FILE]: 'CODEX_POOLER_IMAGE_TAG=1.0.0\nOTHER=1\n' });

    expect(first).toMatchObject({ ok: true, fingerprint: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(same).toEqual(first);
    expect(edited).toMatchObject({ ok: true });
    expect((edited as { fingerprint: string }).fingerprint).not.toBe(
      (first as { fingerprint: string }).fingerprint,
    );
  });

  test('checks that the env file is writable through the injected access check', async () => {
    const io = makeIo({ [ENV_FILE]: 'CODEX_POOLER_IMAGE_TAG=1.0.0\n' });
    await resolveComposeEnvTagUpdate(
      {
        composeDocuments: [compose({ app: { image: 'repo:${CODEX_POOLER_IMAGE_TAG}' } })],
        service: 'app',
        newTag: '2',
        envFile: ENV_FILE,
        processEnv: {},
      },
      io,
    );
    expect(io.readFile).toHaveBeenCalledWith(ENV_FILE);
    expect(io.access).toHaveBeenCalledWith(ENV_FILE, expect.any(Number));
  });

  test.each([
    ['repo:${TAG}', 'TAG'],
    ['repo:$TAG', 'TAG'],
    ['repo:${TAG:-latest}', 'TAG'],
    ['repo:${TAG-latest}', 'TAG'],
    ['${REG:-docker.io/lib}/repo:${TAG}', 'TAG'],
    ['localhost:5000/team/repo:${TAG}', 'TAG'],
  ])('accepts %s as a whole-tag interpolation', async (image, variable) => {
    const result = await run(
      { composeDocuments: [compose({ app: { image } })] },
      { [ENV_FILE]: 'TAG=3.2.1\n' },
    );
    expect(result).toMatchObject({ ok: true, variable, currentValue: '3.2.1', services: ['app'] });
  });

  test('an escaped $$ is a literal dollar, not the variable', async () => {
    const result = await run(
      {
        composeDocuments: [compose({ app: { image: 'repo:${TAG}', command: 'echo $$TAG' } })],
      },
      { [ENV_FILE]: 'TAG=1\n' },
    );
    expect(result).toMatchObject({ ok: true, services: ['app'] });
  });

  test('a later compose document overrides the service image of an earlier one', async () => {
    const result = await run(
      {
        composeDocuments: [
          compose({
            app: { image: 'repo:${TAG}' },
            worker: { image: 'repo-worker:${TAG}' },
          }),
          compose({ worker: { image: 'repo-worker:pinned' }, extra: { image: 'repo:${TAG}' } }),
        ],
      },
      { [ENV_FILE]: 'TAG=1\n' },
    );
    expect(result).toMatchObject({ ok: true, services: ['app', 'extra'] });
  });

  test('tolerates shared references and non-object compose content', async () => {
    const shared = { note: 'plain', list: ['a', 1, null] };
    const result = await run(
      {
        composeDocuments: [
          null,
          'not a document',
          compose(
            {
              app: { image: 'repo:${TAG}', labels: shared, extra_hosts: shared },
              odd: 'not a service',
              imageless: { image: 42 },
            },
            { volumes: { data: null }, 'x-shared': shared },
          ),
        ],
      },
      { [ENV_FILE]: 'TAG=1\n' },
    );
    expect(result).toMatchObject({ ok: true, services: ['app'] });
  });

  test('a document without a services map still resolves for other documents', async () => {
    const result = await run(
      {
        composeDocuments: [
          { name: 'stack', services: 'nope' },
          compose({ app: { image: 'repo:${TAG}' } }),
        ],
      },
      { [ENV_FILE]: 'TAG=1\n' },
    );
    expect(result).toMatchObject({ ok: true, services: ['app'] });
  });

  describe('refusals', () => {
    test('no-env-file when no opt-in env file is configured', async () => {
      await expectRefusal(run({ envFile: undefined }), 'no-env-file');
      await expectRefusal(run({ envFile: '' }), 'no-env-file');
    });

    test('variable-not-in-env-file when the env file does not define it', async () => {
      await expectRefusal(
        run({}, { [ENV_FILE]: 'OTHER=1\n# CODEX_POOLER_IMAGE_TAG=9\n' }),
        'variable-not-in-env-file',
        /CODEX_POOLER_IMAGE_TAG/,
      );
    });

    test('variable-duplicated when the env file defines it more than once', async () => {
      await expectRefusal(
        run({}, { [ENV_FILE]: 'CODEX_POOLER_IMAGE_TAG=1\nexport CODEX_POOLER_IMAGE_TAG=2\n' }),
        'variable-duplicated',
      );
    });

    test('env-file-not-writable when the env file cannot be written', async () => {
      await expectRefusal(
        run({}, { [ENV_FILE]: 'CODEX_POOLER_IMAGE_TAG=1\n' }, { writable: false }),
        'env-file-not-writable',
        /writable/,
      );
    });

    test('env-file-unreadable when the env file cannot be read', async () => {
      await expectRefusal(run({}, {}), 'env-file-unreadable', /ENOENT/);
    });

    test('env-file-unreadable keeps a readable reason for non-Error rejections', async () => {
      const io = {
        readFile: vi.fn().mockRejectedValue('boom'),
        access: vi.fn(),
      };
      const result = await resolveComposeEnvTagUpdate(
        {
          composeDocuments: [compose({ app: { image: 'repo:${TAG}' } })],
          service: 'app',
          newTag: '1',
          envFile: ENV_FILE,
          processEnv: {},
        },
        io,
      );
      expect(result).toMatchObject({ ok: false, code: 'env-file-unreadable' });
    });

    test('variable-in-process-env when the process environment sets it (shell wins over .env)', async () => {
      await expectRefusal(
        run({ processEnv: { CODEX_POOLER_IMAGE_TAG: '0.9.0' } }),
        'variable-in-process-env',
        /process environment/,
      );
      await expectRefusal(
        run({ processEnv: { CODEX_POOLER_IMAGE_TAG: '' } }),
        'variable-in-process-env',
      );
    });

    test('an unset process environment entry does not block', async () => {
      const result = await run({ processEnv: { CODEX_POOLER_IMAGE_TAG: undefined } });
      expect(result.ok).toBe(true);
    });

    test('variable-used-outside-image-tag when it is in the repository part of an image', async () => {
      await expectRefusal(
        run({
          composeDocuments: [
            compose({
              app: { image: 'repo:${CODEX_POOLER_IMAGE_TAG}' },
              sidecar: { image: '${CODEX_POOLER_IMAGE_TAG}/sidecar:1.0.0' },
            }),
          ],
        }),
        'variable-used-outside-image-tag',
      );
    });

    test('variable-used-outside-image-tag when the target image uses it in repository and tag', async () => {
      await expectRefusal(
        run(
          {
            composeDocuments: [compose({ app: { image: '${X}/y:${X}' } })],
          },
          { [ENV_FILE]: 'X=1\n' },
        ),
        'variable-used-outside-image-tag',
      );
    });

    test.each([
      ['environment list', { environment: ['VERSION=${CODEX_POOLER_IMAGE_TAG}'] }],
      ['environment map', { environment: { VERSION: '$CODEX_POOLER_IMAGE_TAG' } }],
      ['labels', { labels: { 'org.example.version': '${CODEX_POOLER_IMAGE_TAG:-dev}' } }],
      ['command', { command: ['run', '--tag', '${CODEX_POOLER_IMAGE_TAG}'] }],
    ])('variable-used-outside-image-tag when a service %s uses it', async (_name, extra) => {
      await expectRefusal(
        run({
          composeDocuments: [
            compose({ app: { image: 'repo:${CODEX_POOLER_IMAGE_TAG}', ...extra } }),
          ],
        }),
        'variable-used-outside-image-tag',
      );
    });

    test('variable-used-outside-image-tag when a top-level field or another document uses it', async () => {
      await expectRefusal(
        run({
          composeDocuments: [
            compose(
              { app: { image: 'repo:${CODEX_POOLER_IMAGE_TAG}' } },
              { 'x-version': '${CODEX_POOLER_IMAGE_TAG}' },
            ),
          ],
        }),
        'variable-used-outside-image-tag',
      );
      await expectRefusal(
        run({
          composeDocuments: [
            compose({ app: { image: 'repo:${CODEX_POOLER_IMAGE_TAG}' } }),
            compose({ other: { build: { args: ['V=${CODEX_POOLER_IMAGE_TAG}'] } } }),
          ],
        }),
        'variable-used-outside-image-tag',
      );
    });

    test('a similarly named variable elsewhere is not a use', async () => {
      const result = await run({
        composeDocuments: [
          compose({
            app: { image: 'repo:${CODEX_POOLER_IMAGE_TAG}' },
            other: {
              image: 'other:${CODEX_POOLER_IMAGE_TAG_OTHER}',
              environment: ['A=$CODEX_POOLER_IMAGE_TAG_EXTRA'],
            },
          }),
        ],
      });
      expect(result).toMatchObject({ ok: true, services: ['app'] });
    });

    test.each([
      ['required with message', 'repo:${CODEX_POOLER_IMAGE_TAG:?set it}'],
      ['required without colon', 'repo:${CODEX_POOLER_IMAGE_TAG?set it}'],
      ['alternative value', 'repo:${CODEX_POOLER_IMAGE_TAG:+x}'],
      ['prefix around the variable', 'repo:v${CODEX_POOLER_IMAGE_TAG}'],
      ['suffix around the variable', 'repo:${CODEX_POOLER_IMAGE_TAG}-alpine'],
      ['two variables in the tag', 'repo:${CODEX_POOLER_IMAGE_TAG}${OTHER}'],
      ['nested default', 'repo:${CODEX_POOLER_IMAGE_TAG:-${OTHER}}'],
      ['digest after the tag', 'repo:${CODEX_POOLER_IMAGE_TAG}@sha256:abc'],
    ])('unsupported-interpolation for %s', async (_name, image) => {
      await expectRefusal(
        run({ composeDocuments: [compose({ app: { image } })] }),
        'unsupported-interpolation',
      );
    });

    test('unsupported-interpolation when a sibling service uses an unsupported form', async () => {
      await expectRefusal(
        run({
          composeDocuments: [
            compose({
              app: { image: 'repo:${CODEX_POOLER_IMAGE_TAG}' },
              migrate: { image: 'repo:${CODEX_POOLER_IMAGE_TAG:?needed}' },
            }),
          ],
        }),
        'unsupported-interpolation',
      );
    });

    test('image-not-interpolated when the tag is a literal or missing', async () => {
      for (const image of ['repo:1.0.0', 'repo', '${REG}/repo:1.0.0', 'repo:$$TAG', 'repo:']) {
        await expectRefusal(
          run({ composeDocuments: [compose({ app: { image } })] }),
          'image-not-interpolated',
        );
      }
    });

    test('service-not-found when the service or its image is missing', async () => {
      await expectRefusal(run({ service: 'ghost' }), 'service-not-found');
      await expectRefusal(
        run({ composeDocuments: [compose({ app: { restart: 'no' } })] }),
        'service-not-found',
      );
      await expectRefusal(run({ composeDocuments: [] }), 'service-not-found');
    });

    test.each([
      ['a newline', '1.1.0\nINJECTED=1'],
      ['a second variable', '1.1.0 OTHER=2'],
      ['a space', '1 1'],
      ['an equals sign', 'a=b'],
      ['a quote', '1.0"'],
      ['a dollar', '$HOME'],
      ['a leading dot', '.1'],
      ['a leading dash', '-1'],
      ['the empty string', ''],
      ['129 characters', 'a'.repeat(129)],
    ])('invalid-tag for a tag with %s', async (_name, newTag) => {
      await expectRefusal(run({ newTag }), 'invalid-tag');
    });

    test('invalid-tag for a missing or non-string tag', async () => {
      await expectRefusal(run({ newTag: undefined }), 'invalid-tag');
      await expectRefusal(run({ newTag: 7 as unknown as string }), 'invalid-tag');
    });

    test.each(['1.2.3', 'v1', '_x', 'A-b_c.d', `a${'b'.repeat(127)}`])(
      'accepts the valid tag %s',
      async (newTag) => {
        const result = await run({ newTag });
        expect(result).toMatchObject({ ok: true, nextValue: newTag });
      },
    );

    test('env-value-unsupported when the existing value cannot be parsed', async () => {
      await expectRefusal(
        run({}, { [ENV_FILE]: "CODEX_POOLER_IMAGE_TAG='unterminated\n" }),
        'env-value-unsupported',
      );
      await expectRefusal(
        run({}, { [ENV_FILE]: 'CODEX_POOLER_IMAGE_TAG="1.0" trailing\n' }),
        'env-value-unsupported',
      );
    });
  });

  describe('default file system access', () => {
    test('reads and checks the real file through node:fs/promises', async () => {
      const readSpy = vi.spyOn(fs, 'readFile').mockResolvedValue('TAG=5\n' as never);
      const accessSpy = vi.spyOn(fs, 'access').mockResolvedValue(undefined);

      const result = await resolveComposeEnvTagUpdate({
        composeDocuments: [compose({ app: { image: 'repo:${TAG}' } })],
        service: 'app',
        newTag: '6',
        envFile: ENV_FILE,
        processEnv: {},
      });

      expect(result).toMatchObject({ ok: true, currentValue: '5', nextValue: '6' });
      expect(readSpy).toHaveBeenCalledWith(ENV_FILE, 'utf8');
      expect(accessSpy).toHaveBeenCalledWith(ENV_FILE, expect.any(Number));
    });

    test('defaults the process environment to process.env', async () => {
      vi.spyOn(fs, 'readFile').mockResolvedValue('ZZ_COMPOSE_ENV_TAG_TEST=5\n' as never);
      vi.spyOn(fs, 'access').mockResolvedValue(undefined);
      vi.stubEnv('ZZ_COMPOSE_ENV_TAG_TEST', 'from-shell');
      try {
        await expectRefusal(
          resolveComposeEnvTagUpdate({
            composeDocuments: [compose({ app: { image: 'repo:${ZZ_COMPOSE_ENV_TAG_TEST}' } })],
            service: 'app',
            newTag: '6',
            envFile: ENV_FILE,
          }),
          'variable-in-process-env',
        );
      } finally {
        vi.unstubAllEnvs();
      }
    });

    test('exposes the default io for reuse', async () => {
      vi.spyOn(fs, 'readFile').mockResolvedValue('X=1' as never);
      await expect(defaultComposeEnvFileIo.readFile('/a')).resolves.toBe('X=1');
    });
  });
});

describe('parseComposeEnvEntries', () => {
  test('reads KEY=value, export, colon, comments and blank lines', () => {
    const entries = parseComposeEnvEntries(
      [
        '# a comment',
        '',
        '   ',
        'A=1',
        'export B=two',
        '  C = three  ',
        'D: four',
        'E=five # trailing',
        'F=# whole value is a comment',
        'G=',
        'H=a#b',
        'not an assignment',
        '# COMMENTED=1',
        'I.J-K=dots',
      ].join('\n'),
    );
    expect(entries).toEqual([
      { name: 'A', value: '1' },
      { name: 'B', value: 'two' },
      { name: 'C', value: 'three' },
      { name: 'D', value: 'four' },
      { name: 'E', value: 'five' },
      { name: 'F', value: '' },
      { name: 'G', value: '' },
      { name: 'H', value: 'a#b' },
      { name: 'I.J-K', value: 'dots' },
    ]);
  });

  test('reads quoted values, escapes and trailing comments', () => {
    const entries = parseComposeEnvEntries(
      [
        "A='single # kept'",
        'B="double # kept"',
        'C="line\\nbreak\\ttab\\\\ \\"q\\""',
        "D='it\\'s'",
        'E="x"  # note',
        "F='y' # note",
        'G="unknown \\z escape"',
      ].join('\r\n'),
    );
    expect(entries).toEqual([
      { name: 'A', value: 'single # kept' },
      { name: 'B', value: 'double # kept' },
      { name: 'C', value: 'line\nbreak\ttab\\ "q"' },
      { name: 'D', value: "it's" },
      { name: 'E', value: 'x' },
      { name: 'F', value: 'y' },
      { name: 'G', value: 'unknown \\z escape' },
    ]);
  });

  test('reads a quoted value that spans lines without treating inner lines as keys', () => {
    const entries = parseComposeEnvEntries(
      ['A="first', 'B=inner', 'last"', 'C=after', "D='one", "two'", 'E=end'].join('\n'),
    );
    expect(entries).toEqual([
      { name: 'A', value: 'first\nB=inner\nlast' },
      { name: 'C', value: 'after' },
      { name: 'D', value: 'one\ntwo' },
      { name: 'E', value: 'end' },
    ]);
  });

  test('flags an unterminated quote and trailing text after a quote as unparseable', () => {
    const entries = parseComposeEnvEntries(['A="open', 'still open'].join('\n'));
    expect(entries).toEqual([{ name: 'A', value: undefined }]);
    expect(parseComposeEnvEntries("B='x' y\nC=ok")).toEqual([
      { name: 'B', value: undefined },
      { name: 'C', value: 'ok' },
    ]);
  });
});

describe('extractImageTag', () => {
  test.each([
    ['repo:1.2.3', '1.2.3'],
    ['ghcr.io/a/b:${TAG}', '${TAG}'],
    ['localhost:5000/a/b:v2', 'v2'],
    ['localhost:5000/a/b', undefined],
    ['repo', undefined],
    ['repo:', undefined],
    ['repo:1.2.3@sha256:abc', '1.2.3'],
    ['repo@sha256:abc', undefined],
    ['${REG:-a/b}/repo:3', '3'],
    ['repo:$$x', '$$x'],
    ['${open/repo:3', undefined],
    [undefined, undefined],
    [42, undefined],
  ])('extractImageTag(%j) is %j', (image, expected) => {
    expect(extractImageTag(image)).toBe(expected);
  });
});

describe('refuseDigestOnlyEnvTagUpdate', () => {
  test.each([
    ['a digest update kind', { updateKind: 'digest', runningTag: '1.0.0', newTag: '1.1.0' }],
    ['a candidate tag equal to the running tag', { runningTag: 'latest', newTag: 'latest' }],
  ])('refuses %s and suggests pinning by tag', (_name, input) => {
    const refusal = refuseDigestOnlyEnvTagUpdate(input);

    expect(refusal).toMatchObject({ ok: false, code: 'digest-update-not-stageable' });
    expect(refusal?.reason).toMatch(/digest/);
    expect(refusal?.reason).toMatch(/[Pp]in the image by tag/);
  });

  test('names the unchanged tag in the reason, or says the same tag when it is unknown', () => {
    expect(
      refuseDigestOnlyEnvTagUpdate({ updateKind: 'digest', runningTag: '1.0.0' })?.reason,
    ).toContain('the tag stays 1.0.0 and');
    expect(refuseDigestOnlyEnvTagUpdate({ updateKind: 'digest' })?.reason).toContain(
      'the tag stays the same and',
    );
  });

  test.each([
    ['a tag update', { updateKind: 'tag', runningTag: '1.0.0', newTag: '1.1.0' }],
    ['no update kind and a moved tag', { runningTag: '1.0.0', newTag: '1.1.0' }],
    ['no candidate tag, which resolution refuses itself', { runningTag: '1.0.0' }],
    ['no running tag', { newTag: '1.1.0' }],
  ])('lets %s through', (_name, input) => {
    expect(refuseDigestOnlyEnvTagUpdate(input)).toBeUndefined();
  });
});

describe('getComposeInterpolationVariables', () => {
  test('returns the names, ignoring escapes and non-strings', () => {
    expect(getComposeInterpolationVariables('a:${A}-$B-${C:-d}-$$E-${F?x}')).toEqual([
      'A',
      'B',
      'C',
      'F',
    ]);
    expect(getComposeInterpolationVariables(undefined)).toEqual([]);
    expect(getComposeInterpolationVariables(7)).toEqual([]);
  });
});
