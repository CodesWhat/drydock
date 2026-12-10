import {
  buildComposeSnippet,
  buildDockerRunSnippet,
  isPlaintextControllerUrl,
  parsePublicKey,
  publicKeyComment,
} from '@/utils/portwing-edge';

const KEY = 'kPGd2xqT8vWzN4cRfYbLmJhQ5sUaE7nVwXyZ0AB1CdE='; // gitleaks:allow fake test public key
const CODE = 'dde_0123456789ab_AAAAAAAAAAAAAAAAAAAAAA';
const IMAGE = 'ghcr.io/codeswhat/portwing:1.7.1';

describe('parsePublicKey whitespace handling', () => {
  it('ignores leading whitespace before a bare key', () => {
    expect(parsePublicKey(`  \t${KEY}`)).toBe(KEY);
  });

  it('ignores leading whitespace before the ed25519 prefix', () => {
    expect(parsePublicKey(`\n  ed25519 ${KEY}`)).toBe(KEY);
  });

  it('collapses runs of whitespace between the prefix and the key', () => {
    expect(parsePublicKey(`ed25519    ${KEY}   comment`)).toBe(KEY);
    expect(parsePublicKey(`ed25519\t \t${KEY}`)).toBe(KEY);
  });

  it('only treats the first token as the prefix', () => {
    expect(parsePublicKey(`${KEY} ed25519`)).toBe(KEY);
  });
});

describe('publicKeyComment whitespace handling', () => {
  it('ignores leading whitespace before the prefix', () => {
    expect(publicKeyComment(`  ed25519 ${KEY} edge host`)).toBe('edge host');
  });

  it('collapses runs of whitespace before the comment', () => {
    expect(publicKeyComment(`ed25519   ${KEY}    edge   host`)).toBe('edge host');
  });

  it('returns an empty string when the key line has no comment', () => {
    expect(publicKeyComment(`ed25519 ${KEY}`)).toBe('');
  });

  it('ignores trailing tokens after a bare key', () => {
    expect(publicKeyComment(`${KEY} one two three`)).toBe('');
    expect(publicKeyComment(`${KEY} edge`)).toBe('');
  });
});

describe('isPlaintextControllerUrl anchoring', () => {
  it('only matches a scheme at the start of the URL', () => {
    expect(isPlaintextControllerUrl('https://dd.example.com/?next=http://other')).toBe(false);
    expect(isPlaintextControllerUrl('xhttp://dd.local')).toBe(false);
    expect(isPlaintextControllerUrl('wss://dd.example.com/ws://x')).toBe(false);
    expect(isPlaintextControllerUrl('//dd.local')).toBe(false);
  });

  it('matches http and ws schemes case-insensitively after trimming', () => {
    expect(isPlaintextControllerUrl('\n HTTP://dd.local')).toBe(true);
    expect(isPlaintextControllerUrl(' ws://dd.local ')).toBe(true);
  });
});

describe('buildDockerRunSnippet exact output', () => {
  const head = [
    'docker run -d \\',
    '  --name portwing \\',
    '  --restart unless-stopped \\',
    '  --read-only \\',
    '  --cap-drop ALL \\',
    '  --security-opt no-new-privileges:true \\',
    '  --tmpfs /tmp \\',
    '  --user 65532:65532 \\',
    `  --group-add "$(stat -c '%g' /var/run/docker.sock)" \\`,
    '  -v /var/run/docker.sock:/var/run/docker.sock:ro \\',
    '  -v portwing-stacks:/data/stacks \\',
    '  -v portwing-state:/data/credentials \\',
  ];

  it('mounts the pre-registered key when there is no enrollment code', () => {
    expect(buildDockerRunSnippet('https://dd.example.com/', 'edge-1')).toBe(
      [
        ...head,
        '  -v "$PWD/portwing_ed25519.pem:/run/secrets/portwing_key:ro" \\',
        "  -e DRYDOCK_URL='https://dd.example.com' \\",
        '  -e PRIVATE_KEY_FILE=/run/secrets/portwing_key \\',
        "  -e AGENT_NAME='edge-1' \\",
        `  ${IMAGE}`,
      ].join('\n'),
    );
  });

  it('uses ENROLL_CODE and no insecure opt-ins for an https URL', () => {
    expect(buildDockerRunSnippet('https://dd.example.com', 'edge-1', { enrollCode: CODE })).toBe(
      [
        ...head,
        "  -e DRYDOCK_URL='https://dd.example.com' \\",
        `  -e ENROLL_CODE='${CODE}' \\`,
        "  -e AGENT_NAME='edge-1' \\",
        `  ${IMAGE}`,
      ].join('\n'),
    );
  });

  it('adds both insecure opt-ins, in order, for a plaintext URL with a code', () => {
    expect(buildDockerRunSnippet('ws://dd.local:3000/', 'edge-1', { enrollCode: CODE })).toBe(
      [
        ...head,
        "  -e DRYDOCK_URL='ws://dd.local:3000' \\",
        `  -e ENROLL_CODE='${CODE}' \\`,
        '  -e ALLOW_INSECURE_EDGE_URL=true \\',
        '  -e ALLOW_INSECURE_ENROLLMENT=true \\',
        "  -e AGENT_NAME='edge-1' \\",
        `  ${IMAGE}`,
      ].join('\n'),
    );
  });

  it('shell-quotes single quotes in the enrollment code', () => {
    expect(buildDockerRunSnippet('https://dd.example.com', 'a', { enrollCode: "x'y" })).toContain(
      "  -e ENROLL_CODE='x'\\''y' \\",
    );
  });
});

describe('buildComposeSnippet exact output', () => {
  const head = [
    'services:',
    '  portwing:',
    `    image: ${IMAGE}`,
    '    restart: unless-stopped',
    '    read_only: true',
    '    cap_drop:',
    '      - ALL',
    '    security_opt:',
    '      - no-new-privileges:true',
    '    tmpfs:',
    '      - /tmp',
    '    user: "65532:65532"',
    '    group_add:',
    '      - "${DOCKER_SOCK_GID:?set to the GID of /var/run/docker.sock}"',
    '    volumes:',
    '      - /var/run/docker.sock:/var/run/docker.sock:ro',
    '      - portwing-stacks:/data/stacks',
    '      - portwing-state:/data/credentials',
    '    environment:',
  ];
  const tail = ['', 'volumes:', '  portwing-stacks:', '  portwing-state:'];

  it('references the key secret when there is no enrollment code', () => {
    expect(buildComposeSnippet('https://dd.example.com/', 'edge-1')).toBe(
      [
        ...head,
        '      - DRYDOCK_URL=https://dd.example.com',
        '      - PRIVATE_KEY_FILE=/run/secrets/portwing_key',
        '      - AGENT_NAME=edge-1',
        '    secrets:',
        '      - portwing_key',
        '',
        'secrets:',
        '  portwing_key:',
        '    file: ./portwing_ed25519.pem',
        ...tail,
      ].join('\n'),
    );
  });

  it('uses ENROLL_CODE and no secrets block for an https URL', () => {
    expect(buildComposeSnippet('https://dd.example.com', 'edge-1', { enrollCode: CODE })).toBe(
      [
        ...head,
        '      - DRYDOCK_URL=https://dd.example.com',
        `      - ENROLL_CODE=${CODE}`,
        '      - AGENT_NAME=edge-1',
        ...tail,
      ].join('\n'),
    );
  });

  it('adds both insecure opt-ins, in order, for a plaintext URL with a code', () => {
    expect(buildComposeSnippet('http://dd.local:3000', 'edge-1', { enrollCode: CODE })).toBe(
      [
        ...head,
        '      - DRYDOCK_URL=http://dd.local:3000',
        `      - ENROLL_CODE=${CODE}`,
        '      - ALLOW_INSECURE_EDGE_URL=true',
        '      - ALLOW_INSECURE_ENROLLMENT=true',
        '      - AGENT_NAME=edge-1',
        ...tail,
      ].join('\n'),
    );
  });

  it('escapes quotes in the agent name for the YAML double-quoted context', () => {
    expect(buildComposeSnippet('https://dd.example.com', 'a"b')).toContain(
      '      - AGENT_NAME=a\\"b\n',
    );
  });
});
