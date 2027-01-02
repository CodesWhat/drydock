import { beforeEach, describe, expect, test, vi } from 'vitest';

const { mockGetAgent } = vi.hoisted(() => ({ mockGetAgent: vi.fn() }));

vi.mock('../agent/manager.js', () => ({ getAgent: mockGetAgent }));

import {
  type DockerTriggerCandidate,
  findDockerTriggerForContainer,
  getDockerTriggerSpecificity,
  isAgentLifecycleUnsupported,
  isTriggerCompatibleWithContainer,
  isTriggerStructurallyCompatibleWithContainer,
} from './docker-trigger.js';

const container = { labels: {} } as never;

function compose(
  configuredFile: string | undefined,
  composeFiles: string[],
  extra: Partial<DockerTriggerCandidate> = {},
): DockerTriggerCandidate {
  return {
    type: 'dockercompose',
    configuration: { file: configuredFile },
    getComposeFilesForContainer: () => composeFiles,
    ...extra,
  };
}

function matches(configuredFile: string, composeFile: string): boolean {
  return isTriggerCompatibleWithContainer(compose(configuredFile, [composeFile]), container);
}

const COMPOSE_FILE_NAMES = [
  'compose.yaml',
  'compose.yml',
  'docker-compose.yaml',
  'docker-compose.yml',
];
const AMBIGUOUS_DIRECTORIES = [
  'app',
  'apps',
  'compose',
  'docker',
  'service',
  'services',
  'stack',
  'stacks',
];

describe('default trigger types', () => {
  test('a portainer trigger is found for a container with a compose identity', () => {
    const portainer = { type: 'portainer' };
    const composeContainer = {
      labels: {
        'com.docker.compose.project': 'shop',
        'com.docker.compose.service': 'web',
      },
    } as never;
    expect(
      findDockerTriggerForContainer({ 'portainer.default': portainer as never }, composeContainer),
    ).toBe(portainer);
  });
});

describe('configured compose file resolution', () => {
  test('a whitespace-only compose file path from the container is ignored, not compared', () => {
    const trigger = compose('/srv/a/compose.yaml', ['   ']);
    expect(isTriggerCompatibleWithContainer(trigger, container)).toBe(true);
    expect(getDockerTriggerSpecificity(trigger, container)).toBe('compose-file-fallback');
  });

  test('blank entries are dropped and the rest still matched', () => {
    const trigger = compose('/srv/a/compose.yaml', ['', '/srv/a/compose.yaml']);
    expect(isTriggerCompatibleWithContainer(trigger, container)).toBe(true);
    expect(getDockerTriggerSpecificity(trigger, container)).toBe('compose-file-matched');
  });

  test('compose file paths from the container are trimmed before matching', () => {
    expect(matches('/srv/a/compose.yaml', '  /srv/a/compose.yaml ')).toBe(true);
  });

  test('a configured path is trimmed before matching', () => {
    expect(matches('  /srv/a/compose.yaml ', '/srv/a/compose.yaml')).toBe(true);
    expect(matches('  /srv/a/compose.yaml ', '/srv/b/other/compose.yaml')).toBe(false);
  });

  test('a null default path falls back to the configured file', () => {
    const trigger = compose('/srv/a/compose.yaml', ['/other/b/compose.yaml'], {
      getDefaultComposeFilePath: () => null,
    });
    expect(isTriggerCompatibleWithContainer(trigger, container)).toBe(false);
  });

  test('a blank default path falls back to the configured file', () => {
    const trigger = compose('/srv/a/compose.yaml', ['/other/b/compose.yaml'], {
      getDefaultComposeFilePath: () => '   ',
    });
    expect(isTriggerCompatibleWithContainer(trigger, container)).toBe(false);
  });

  test('a default path wins over the configured file', () => {
    const trigger = compose('/srv/a/compose.yaml', ['/srv/b/compose.yaml'], {
      getDefaultComposeFilePath: () => '/srv/b/compose.yaml',
    });
    expect(isTriggerCompatibleWithContainer(trigger, container)).toBe(true);
    expect(getDockerTriggerSpecificity(trigger, container)).toBe('compose-file-matched');
  });
});

describe('specificity', () => {
  test('a configured file without Compose provenance is a fallback', () => {
    expect(getDockerTriggerSpecificity(compose('/srv/a/compose.yaml', []), container)).toBe(
      'compose-file-fallback',
    );
  });

  test('a compose trigger without a configured file is a catch-all even when the container has files', () => {
    expect(
      getDockerTriggerSpecificity(compose(undefined, ['/srv/a/compose.yaml']), container),
    ).toBe('compose-catch-all');
    expect(getDockerTriggerSpecificity(compose('   ', ['/srv/a/compose.yaml']), container)).toBe(
      'compose-catch-all',
    );
  });

  test('a single matching file among several is enough for a verified match', () => {
    const trigger = compose('/srv/a/compose.yaml', ['/other/compose.yaml', '/srv/a/compose.yaml']);
    expect(isTriggerCompatibleWithContainer(trigger, container)).toBe(true);
    expect(getDockerTriggerSpecificity(trigger, container)).toBe('compose-file-matched');
  });

  test('a mismatched configured file is a catch-all and not compatible', () => {
    const trigger = compose('/srv/a/compose.yaml', [
      '/other/b/compose.yaml',
      '/third/c/compose.yaml',
    ]);
    expect(isTriggerCompatibleWithContainer(trigger, container)).toBe(false);
    expect(getDockerTriggerSpecificity(trigger, container)).toBe('compose-catch-all');
  });

  test('a non-compose trigger is generic', () => {
    expect(getDockerTriggerSpecificity({ type: 'docker' }, container)).toBe('docker-generic');
  });
});

describe('compose affinity only applies to compose triggers', () => {
  test('a docker trigger with a configured file is compatible whatever the compose files', () => {
    const trigger = {
      ...compose('/srv/a/compose.yaml', ['/other/b/compose.yaml']),
      type: 'docker',
    };
    expect(isTriggerStructurallyCompatibleWithContainer(trigger, container)).toBe(true);
  });
});

describe('compose file matching', () => {
  test('identical relative paths match even when no suffix rule would accept them', () => {
    expect(matches('compose.yaml', 'compose.yaml')).toBe(true);
  });

  test('a configured directory without a trailing slash does not claim a sibling that shares its prefix', () => {
    expect(matches('/srv/stack', '/srv/stackfoo/compose.yaml')).toBe(false);
  });

  test('a relative configured directory with a trailing slash claims the files inside it', () => {
    expect(matches('stack/', 'stack/compose.yaml')).toBe(true);
  });

  test('a configured directory claims a compose file nested below it, but not other files', () => {
    expect(matches('/srv/stack', '/srv/stack/sub/compose.yaml')).toBe(true);
    expect(matches('/srv/stack', '/srv/stack/sub/other.yml')).toBe(false);
  });

  test.each(COMPOSE_FILE_NAMES)(
    '%s is a compose file name inside a configured directory',
    (name) => {
      expect(matches('/srv/stack', `/srv/stack/${name}`)).toBe(true);
      expect(matches('/srv/stack', `/srv/stack/${name}.bak`)).toBe(false);
    },
  );

  test.each(AMBIGUOUS_DIRECTORIES)(
    'a shared %s directory alone does not tie two different roots together',
    (directory) => {
      expect(matches(`/b/${directory}/compose.yaml`, `/a/${directory}/compose.yaml`)).toBe(false);
      expect(matches(`/y/${directory}`, `/x/${directory}/compose.yaml`)).toBe(false);
    },
  );

  test('a shared directory with an ordinary name does tie two roots together', () => {
    expect(matches('/b/foo/compose.yaml', '/a/foo/compose.yaml')).toBe(true);
    expect(matches('/y/myproj', '/x/myproj/compose.yaml')).toBe(true);
  });

  test('a non-generic file name needs only the file name in common', () => {
    expect(matches('/z/y/custom.yml', '/a/x/custom.yml')).toBe(true);
    expect(matches('/z/y/custom.yml', '/a/x/other.yml')).toBe(false);
  });

  test('a generic file name alone is not enough', () => {
    expect(matches('/z/y/compose.yaml', '/a/x/compose.yaml')).toBe(false);
  });

  test('a directory in common is not enough when the container file is not a compose file name', () => {
    expect(matches('/y/myproj', '/x/myproj/custom.yml')).toBe(false);
  });

  test('a relative path equal to the configured one apart from a leading slash is still ambiguous', () => {
    expect(matches('/docker/compose.yaml', 'docker/compose.yaml')).toBe(false);
  });

  test('the current directory is not a directory in common', () => {
    expect(matches('.', 'compose.yaml')).toBe(false);
  });

  test('a trailing slash on the configured directory does not add a path segment', () => {
    expect(matches('myproj/', '/x/myproj/compose.yaml')).toBe(true);
  });
});

describe('longer shared suffixes are not ambiguous', () => {
  test('a shared ambiguous directory below a longer common suffix still ties the roots together', () => {
    expect(matches('/z/y/docker/compose.yaml', '/a/y/docker/compose.yaml')).toBe(true);
    expect(matches('/w/y/stack', '/x/y/stack/compose.yaml')).toBe(true);
  });
});

describe('agent routing', () => {
  const composeLabels = {
    'com.docker.compose.project': 'shop',
    'com.docker.compose.service': 'web',
  };

  test.each(['docker', 'dockercompose', 'portainer'])(
    'a local %s trigger is not compatible with a container owned by an agent',
    (type) => {
      const owned = { agent: 'edge1', labels: composeLabels } as never;
      expect(isTriggerCompatibleWithContainer({ type }, owned)).toBe(false);
      expect(isTriggerCompatibleWithContainer({ type, agent: 'edge1' }, owned)).toBe(true);
    },
  );
});

describe('isAgentLifecycleUnsupported', () => {
  beforeEach(() => {
    mockGetAgent.mockReset();
  });

  test('a container with no agent is never unsupported, whatever an agent lookup would say', () => {
    mockGetAgent.mockReturnValue({ hasControllerDockerTransport: () => false });
    expect(isAgentLifecycleUnsupported({ watcher: 'local' } as never)).toBe(false);
    expect(mockGetAgent).not.toHaveBeenCalled();
  });

  test('an agent that is not connected is not decided here', () => {
    mockGetAgent.mockReturnValue(undefined);
    expect(isAgentLifecycleUnsupported({ agent: 'edge1', watcher: 'local' } as never)).toBe(false);
    expect(mockGetAgent).toHaveBeenCalledWith('edge1');
  });

  test('an agent without controller docker transport for the watcher is unsupported', () => {
    const hasControllerDockerTransport = vi.fn().mockReturnValue(false);
    mockGetAgent.mockReturnValue({ hasControllerDockerTransport });
    expect(isAgentLifecycleUnsupported({ agent: 'edge1', watcher: 'w1' } as never)).toBe(true);
    expect(hasControllerDockerTransport).toHaveBeenCalledWith('w1');
  });

  test('an agent with controller docker transport is supported', () => {
    mockGetAgent.mockReturnValue({ hasControllerDockerTransport: () => true });
    expect(isAgentLifecycleUnsupported({ agent: 'edge1', watcher: 'w1' } as never)).toBe(false);
  });
});
