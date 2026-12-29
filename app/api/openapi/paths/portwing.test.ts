import { describe, expect, test } from 'vitest';
import { errorResponse, noContentResponse } from '../common.js';
import { portwingPaths } from './portwing.js';

describe('portwingPaths', () => {
  describe('/api/v1/portwing/keys GET', () => {
    const getPath = portwingPaths['/api/v1/portwing/keys'].get;

    test('has tag Portwing', () => {
      expect(getPath.tags).toStrictEqual(['Portwing']);
    });

    test('operationId is listPortwingKeys', () => {
      expect(getPath.operationId).toBe('listPortwingKeys');
    });

    test('summary is correct', () => {
      expect(getPath.summary).toBe('List all registered edge-agent keys');
    });

    test('description documents default enable and emergency disable', () => {
      expect(getPath.description).toMatch(/enabled by default/i);
      expect(getPath.description).toContain('DD_EXPERIMENTAL_PORTWING=false');
    });

    test('200 response is a json array', () => {
      const schema = getPath.responses[200].content?.['application/json']?.schema;
      expect(schema).toMatchObject({ type: 'array' });
    });

    test('200 items schema contains keyId, pubkey, label, createdAt, revokedAt', () => {
      const schema = getPath.responses[200].content?.['application/json']?.schema as {
        type: string;
        items: { properties: Record<string, unknown> };
      };
      expect(Object.keys(schema.items.properties)).toStrictEqual([
        'keyId',
        'pubkey',
        'label',
        'createdAt',
        'revokedAt',
      ]);
    });

    test('keyId schema has 16-char hex pattern', () => {
      const schema = getPath.responses[200].content?.['application/json']?.schema as {
        items: { properties: { keyId: { pattern: string } } };
      };
      expect(schema.items.properties.keyId.pattern).toBe('^[0-9a-f]{16}$');
    });

    test('revokedAt schema allows null (type array includes null)', () => {
      const schema = getPath.responses[200].content?.['application/json']?.schema as {
        items: { properties: { revokedAt: { type: unknown } } };
      };
      const revokedAtType = schema.items.properties.revokedAt.type;
      expect(Array.isArray(revokedAtType)).toBe(true);
      expect(revokedAtType).toContain('null');
    });

    test('401 response is authentication error', () => {
      expect(getPath.responses[401]).toStrictEqual(errorResponse('Authentication required'));
    });
  });

  describe('/api/v1/portwing/keys POST', () => {
    const postPath = portwingPaths['/api/v1/portwing/keys'].post;

    test('has tag Portwing', () => {
      expect(postPath.tags).toStrictEqual(['Portwing']);
    });

    test('operationId is createPortwingKey', () => {
      expect(postPath.operationId).toBe('createPortwingKey');
    });

    test('summary is correct', () => {
      expect(postPath.summary).toBe('Register a new authorized edge-agent key');
    });

    test('description documents default enable and emergency disable', () => {
      expect(postPath.description).toMatch(/enabled by default/i);
      expect(postPath.description).toContain('DD_EXPERIMENTAL_PORTWING=false');
    });

    test('request body requires pubkeyBase64 and label', () => {
      const schema = postPath.requestBody.content['application/json'].schema as {
        required: string[];
      };
      expect(schema.required).toStrictEqual(['pubkeyBase64', 'label']);
    });

    test('request body is required', () => {
      expect(postPath.requestBody.required).toBe(true);
    });

    test('request body schema has no additionalProperties', () => {
      const schema = postPath.requestBody.content['application/json'].schema as {
        additionalProperties: boolean;
      };
      expect(schema.additionalProperties).toBe(false);
    });

    test('201 response schema requires keyId, label, createdAt', () => {
      const schema = postPath.responses[201].content?.['application/json']?.schema as {
        required: string[];
      };
      expect(schema.required).toStrictEqual(['keyId', 'label', 'createdAt']);
    });

    test('201 keyId has hex pattern', () => {
      const schema = postPath.responses[201].content?.['application/json']?.schema as {
        properties: { keyId: { pattern: string } };
      };
      expect(schema.properties.keyId.pattern).toBe('^[0-9a-f]{16}$');
    });

    test('400 response is malformed error', () => {
      expect(postPath.responses[400]).toStrictEqual(
        errorResponse('Malformed request — invalid pubkeyBase64 or missing fields'),
      );
    });

    test('401 response is authentication error', () => {
      expect(postPath.responses[401]).toStrictEqual(errorResponse('Authentication required'));
    });

    test('403 response covers an API key caller and a recovery-code session', () => {
      expect(postPath.responses[403]).toStrictEqual(
        errorResponse(
          'The caller is an API key, anonymous, or lacks the admin role, or the calling session signed in with a recovery code',
        ),
      );
    });

    test('description documents the recovery-code refusal and its reason', () => {
      expect(postPath.description).toContain('recovery code');
      expect(postPath.description).toContain('`details.reason` of `recovery-assurance`');
    });

    test('409 response is duplicate key error', () => {
      expect(postPath.responses[409]).toStrictEqual(
        errorResponse('An active key with this keyId already exists'),
      );
    });
  });

  describe('/api/v1/portwing/keys/{keyId} DELETE', () => {
    const deletePath = portwingPaths['/api/v1/portwing/keys/{keyId}'].delete;

    test('has tag Portwing', () => {
      expect(deletePath.tags).toStrictEqual(['Portwing']);
    });

    test('operationId is revokePortwingKey', () => {
      expect(deletePath.operationId).toBe('revokePortwingKey');
    });

    test('summary is correct', () => {
      expect(deletePath.summary).toBe('Revoke a registered edge-agent key');
    });

    test('description documents default enable and emergency disable', () => {
      expect(deletePath.description).toMatch(/enabled by default/i);
      expect(deletePath.description).toContain('DD_EXPERIMENTAL_PORTWING=false');
    });

    test('keyId path param has correct name and pattern', () => {
      const param = deletePath.parameters[0];
      expect(param.name).toBe('keyId');
      expect(param.in).toBe('path');
      expect(param.required).toBe(true);
      expect(param.schema).toStrictEqual({ type: 'string', pattern: '^[0-9a-f]{16}$' });
    });

    test('204 response is noContentResponse', () => {
      expect(deletePath.responses[204]).toStrictEqual(noContentResponse);
    });

    test('400 response describes invalid format', () => {
      expect(deletePath.responses[400]).toStrictEqual(
        errorResponse('Invalid keyId format — must be exactly 16 lowercase hex characters'),
      );
    });

    test('401 response is authentication error', () => {
      expect(deletePath.responses[401]).toStrictEqual(errorResponse('Authentication required'));
    });

    test('404 response describes missing active key', () => {
      expect(deletePath.responses[404]).toStrictEqual(
        errorResponse('No active key found with the given keyId'),
      );
    });
  });

  test('portwingPaths exports exactly the expected path keys', () => {
    expect(Object.keys(portwingPaths)).toStrictEqual([
      '/api/v1/portwing/enrollment-codes',
      '/api/v1/portwing/enrollment-codes/{codeId}',
      '/api/v1/portwing/keys',
      '/api/v1/portwing/keys/{keyId}',
    ]);
  });

  test('GET /api/v1/portwing/keys 200 response uses jsonResponse helper shape', () => {
    const response = portwingPaths['/api/v1/portwing/keys'].get.responses[200];
    expect(response).toHaveProperty('description');
    expect(response).toHaveProperty('content');
    expect(response.content).toHaveProperty('application/json');
  });

  test('POST /api/v1/portwing/keys 201 response uses jsonResponse helper shape', () => {
    const response = portwingPaths['/api/v1/portwing/keys'].post.responses[201];
    expect(response).toHaveProperty('description');
    expect(response).toHaveProperty('content');
    expect(response.content).toHaveProperty('application/json');
  });

  test('full GET path matches expected shape', () => {
    const getPath = portwingPaths['/api/v1/portwing/keys'].get;
    expect(getPath).toMatchObject({
      tags: ['Portwing'],
      operationId: 'listPortwingKeys',
      responses: {
        401: errorResponse('Authentication required'),
      },
    });
  });

  test('full DELETE path matches expected shape', () => {
    const deletePath = portwingPaths['/api/v1/portwing/keys/{keyId}'].delete;
    expect(deletePath).toMatchObject({
      tags: ['Portwing'],
      operationId: 'revokePortwingKey',
      responses: {
        204: noContentResponse,
        401: errorResponse('Authentication required'),
        404: errorResponse('No active key found with the given keyId'),
      },
    });
  });
});

describe('portwingPaths enrollment codes', () => {
  const collection = portwingPaths['/api/v1/portwing/enrollment-codes'];
  const item = portwingPaths['/api/v1/portwing/enrollment-codes/{codeId}'];

  test('lists, mints and revokes with distinct operation ids', () => {
    expect([
      collection.get.operationId,
      collection.post.operationId,
      item.delete.operationId,
    ]).toStrictEqual([
      'listPortwingEnrollmentCodes',
      'createPortwingEnrollmentCode',
      'revokePortwingEnrollmentCode',
    ]);
  });

  test('the mint response carries the one-time code and the listing never does', () => {
    const minted = collection.post.responses[201].content['application/json'].schema;
    expect(minted.required).toContain('code');
    expect(minted.properties.code.pattern).toBe('^dde_[0-9a-f]{12}_[A-Za-z0-9_-]{22}$');
    const listed = collection.get.responses[200].content['application/json'].schema.items;
    expect(listed.properties).not.toHaveProperty('code');
    expect(listed.properties.status.enum).toStrictEqual([
      'pending',
      'consumed',
      'expired',
      'revoked',
    ]);
  });

  test('the request body bounds the label and lifetime to the contract', () => {
    const body = collection.post.requestBody.content['application/json'].schema;
    expect(body.required).toStrictEqual(['label']);
    expect(body.properties.expiresInHours).toMatchObject({ maximum: 168, default: 24 });
  });

  test('documents the status codes the router answers', () => {
    expect(Object.keys(collection.post.responses).map(Number)).toStrictEqual([
      201, 400, 401, 403, 409,
    ]);
    expect(Object.keys(item.delete.responses).map(Number)).toStrictEqual([
      204, 400, 401, 403, 404, 409,
    ]);
  });
});

describe('portwing admin session refusals', () => {
  test.each([
    ['GET keys', portwingPaths['/api/v1/portwing/keys'].get],
    ['DELETE key', portwingPaths['/api/v1/portwing/keys/{keyId}'].delete],
    ['GET enrollment codes', portwingPaths['/api/v1/portwing/enrollment-codes'].get],
    ['DELETE enrollment code', portwingPaths['/api/v1/portwing/enrollment-codes/{codeId}'].delete],
  ])('%s documents the API key and admin role 403', (_name, operation) => {
    expect(operation.responses[403]).toStrictEqual(
      errorResponse('The caller is an API key, or lacks the admin role'),
    );
  });

  test('minting a code documents the role and recovery-session 403', () => {
    expect(portwingPaths['/api/v1/portwing/enrollment-codes'].post.responses[403]).toStrictEqual(
      errorResponse(
        'The caller is an API key or lacks the admin role, or the calling session signed in with a recovery code',
      ),
    );
  });
});
