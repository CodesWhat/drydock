import { parseRegistryWebhookPayload } from './index.js';

describe('parseRegistryWebhookPayload', () => {
  test('detects Docker Hub payloads', () => {
    const payload = {
      repository: {
        repo_name: 'codeswhat/drydock',
      },
      push_data: {
        tag: '1.5.0',
      },
    };

    expect(parseRegistryWebhookPayload(payload)).toStrictEqual({
      provider: 'dockerhub',
      references: [{ image: 'codeswhat/drydock', tag: '1.5.0' }],
    });
  });

  test('detects ECR EventBridge payloads', () => {
    const payload = {
      source: 'aws.ecr',
      'detail-type': 'ECR Image Action',
      detail: {
        'action-type': 'PUSH',
        result: 'SUCCESS',
        'repository-name': 'backend/api',
        'image-tag': 'latest',
      },
    };

    expect(parseRegistryWebhookPayload(payload)).toStrictEqual({
      provider: 'ecr',
      references: [{ image: 'backend/api', tag: 'latest' }],
    });
  });

  test('detects Docker Distribution notification envelopes', () => {
    const payload = {
      events: [
        {
          action: 'push',
          target: {
            mediaType: 'application/vnd.docker.distribution.manifest.v2+json',
            digest: 'sha256:abc',
            repository: 'group/project/image',
            tag: 'latest',
          },
          request: { host: 'registry.gitlab.example.com' },
        },
      ],
    };

    expect(parseRegistryWebhookPayload(payload)).toStrictEqual({
      provider: 'distribution',
      references: [
        {
          image: 'registry.gitlab.example.com/group/project/image',
          tag: 'latest',
          digest: 'sha256:abc',
        },
      ],
    });
  });

  test('recognizes a Distribution envelope with nothing to check as an empty result', () => {
    const payload = {
      events: [{ action: 'pull', target: { repository: 'library/nginx', tag: 'latest' } }],
    };

    expect(parseRegistryWebhookPayload(payload)).toStrictEqual({
      provider: 'distribution',
      references: [],
    });
  });

  test('returns undefined for a malformed Distribution envelope', () => {
    expect(parseRegistryWebhookPayload({ events: 'push' })).toBeUndefined();
    expect(parseRegistryWebhookPayload({ events: [] })).toBeUndefined();
  });

  test('returns undefined when the payload does not match a supported format', () => {
    expect(parseRegistryWebhookPayload({ unsupported: true })).toBeUndefined();
  });
});
