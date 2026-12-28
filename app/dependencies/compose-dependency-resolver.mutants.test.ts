import {
  resetComposeReadWarnings,
  resolveComposeDependsOn,
} from './compose-dependency-resolver.js';

beforeEach(() => {
  resetComposeReadWarnings();
});

function container(configFiles: string, workingDirectory?: string) {
  return {
    labels: {
      'com.docker.compose.service': 'web',
      'com.docker.compose.project.config_files': configFiles,
      ...(workingDirectory ? { 'com.docker.compose.project.working_dir': workingDirectory } : {}),
    },
  };
}

function parserReturning(compose: unknown) {
  return { getComposeFileAsObject: vi.fn(async (_filePath: string) => compose) };
}

const unreadableParser = {
  getComposeFileAsObject: vi.fn(async (_filePath: string): Promise<never> => {
    throw new Error('ENOENT');
  }),
};

async function warningsFor(configFiles: string) {
  const result = await resolveComposeDependsOn(container(configFiles), {
    composeFileParser: unreadableParser,
  });
  return result.warnings;
}

describe('compose file paths from labels', () => {
  test('trims each entry and ignores empty ones', async () => {
    const composeFileParser = parserReturning({ services: { web: {} } });

    const result = await resolveComposeDependsOn(container(' a.yml , b.yml,', '/opt/stack'), {
      composeFileParser,
    });

    expect(composeFileParser.getComposeFileAsObject.mock.calls).toEqual([
      ['/opt/stack/a.yml'],
      ['/opt/stack/b.yml'],
    ]);
    expect(result).toEqual({ dependsOn: [], warnings: [] });
  });

  test('keeps a relative path as written when there is no working directory', async () => {
    const composeFileParser = parserReturning({ services: { web: {} } });

    await resolveComposeDependsOn(container('compose.yml'), { composeFileParser });

    expect(composeFileParser.getComposeFileAsObject).toHaveBeenCalledWith('compose.yml');
  });
});

describe('compose file contents', () => {
  test('ignores depends_on entries that are not strings', async () => {
    const result = await resolveComposeDependsOn(container('/s/compose.yml'), {
      composeFileParser: parserReturning({
        services: { web: { depends_on: [1, null, 'db'] }, db: {} },
      }),
    });

    expect(result).toEqual({ dependsOn: ['db'], warnings: [] });
  });

  test('tolerates a compose file that parses to nothing', async () => {
    await expect(
      resolveComposeDependsOn(container('/s/compose.yml'), {
        composeFileParser: parserReturning(null),
      }),
    ).resolves.toEqual({ dependsOn: [], warnings: [] });
  });

  test('lists every file read in a dropped-edge warning', async () => {
    const result = await resolveComposeDependsOn(container('/s/a.yml,/s/b.yml'), {
      composeFileParser: parserReturning({ services: { web: { depends_on: ['ghost'] } } }),
    });

    expect(result.warnings).toEqual([
      'Compose service "web" depends on unknown service "ghost" not defined in /s/a.yml, /s/b.yml — edge dropped.',
    ]);
  });
});

describe('unreadable compose warnings', () => {
  test('warns once for the same set of files in any order', async () => {
    await warningsFor('/s/a.yml,/s/b.yml');

    await expect(warningsFor('/s/b.yml,/s/a.yml')).resolves.toEqual([]);
  });

  test('does not confuse two files with one file whose path joins them', async () => {
    await warningsFor('/a,/b');

    await expect(warningsFor('/a/b')).resolves.toHaveLength(2);
  });

  test('still remembers the newest file after the bounded memory resets', async () => {
    // Each call records one path and one path set, so 500 calls fill the bound.
    for (let index = 0; index < 500; index += 1) {
      await warningsFor(`/s/${index}.yml`);
    }
    await expect(warningsFor('/s/newest.yml')).resolves.toHaveLength(2);

    await expect(warningsFor('/s/newest.yml')).resolves.toEqual([]);
  });
});
