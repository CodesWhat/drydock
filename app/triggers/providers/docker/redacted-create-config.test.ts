import { assertVisibleCreateConfig } from './redacted-create-config.js';

test('names every hidden field, never a value', () => {
  expect(() =>
    assertVisibleCreateConfig(
      {
        Env: ['<redacted>', 'SETTING=<redacted>'],
        HostConfig: {
          Binds: ['<redacted>:/data:ro'],
          Mounts: [{ Type: 'bind', Source: '<redacted>' }],
          LogConfig: { Config: { endpoint: 'url=do-not-disclose', 'splunk-auth': '<redacted>' } },
        },
        NetworkingConfig: { EndpointsConfig: { lan: { Aliases: ['<redacted>'] } } },
      },
      'web',
    ),
  ).toThrow(
    new Error(
      'Cannot recreate container web. The Docker proxy hides values Drydock needs in ' +
        'Env[0], Env[1], HostConfig.Binds[0], HostConfig.Mounts[0].Source, ' +
        'HostConfig.LogConfig.Config.splunk-auth, NetworkingConfig.EndpointsConfig.lan.Aliases[0]. ' +
        'See the socket proxy guide at https://getdrydock.com/docs/guides/socket-proxy.',
    ),
  );
});

test('allows the marker inside longer text, empty values and the Podman log path', () => {
  expect(() =>
    assertVisibleCreateConfig(
      {
        Env: ['OTHER=contains <redacted>', 'a=b=<redacted>', 'PLAIN'],
        Cmd: ['echo', 'x=<redacted>'],
        Healthcheck: null,
        Tty: false,
        HostConfig: {
          Binds: ['/path/<redacted>:/backup', 'volume:/<redacted>'],
          LogConfig: { Type: 'k8s-file', Path: '<redacted>' },
        },
      },
      'web',
    ),
  ).not.toThrow();
});
