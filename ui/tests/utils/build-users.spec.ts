import { buildUsers } from '@/utils/build-users';
import { makeBuild } from '../helpers/builds';

describe('build users', () => {
  const build = makeBuild({ tag: 'homelab/backup:3', imageId: 'sha256:new' });
  const container = (
    name: string,
    tag: string | undefined,
    extra: object = {},
    image: object = {},
  ) => ({
    id: name,
    name,
    watcher: 'local',
    image: {
      name: 'homelab/backup',
      id: 'sha256:old',
      tag: { value: tag },
      registry: { url: 'https://registry-1.docker.io/v2' },
      ...image,
    },
    ...extra,
  });

  it('separates this tag from other tags and marks the current image', () => {
    const users = buildUsers(build, [
      container('new', '3', {}, { id: 'sha256:new' }),
      container('old', '3', {}, { registry: undefined }),
      container('other', '2'),
      container('untagged', undefined),
      container('agent', '3', { agent: 'x' }),
      container('elsewhere', '3', { watcher: 'nas' }),
      container('unrelated', '3', {}, { name: 'nginx' }),
      container('private', '3', {}, { registry: { url: 'https://ghcr.io/v2' } }),
      { id: 'bare', watcher: 'local' },
    ] as never);
    expect(users.same.map((user) => [user.name, user.current])).toEqual([
      ['new', true],
      ['old', false],
    ]);
    expect(users.other.map((user) => user.tag)).toEqual(['2', 'latest']);
  });

  it('marks only running containers the server would accept as selectable', () => {
    const users = buildUsers(build, [
      container('ok', '3', { status: 'running', labels: null }),
      container('stopped', '3', { status: 'stopped' }),
      container('app-old-1700000000000', '3', { status: 'running' }),
    ] as never);
    expect(users.same.map((user) => user.selectable)).toEqual([true, false, false]);
  });
});
