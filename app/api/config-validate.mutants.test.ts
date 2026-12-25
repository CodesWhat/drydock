import { createMockResponse } from '../test/helpers.js';
import { validateCandidateConfiguration } from './config-validate.js';

vi.mock('./audit-events.js', () => ({ recordAuditEvent: vi.fn() }));

const NOT_AN_OBJECT =
  'Request body must be a JSON object: either { "yaml": "<document text>" } ' +
  'or the configuration tree itself';

test.each([
  ['missing', undefined],
  ['null', null],
  ['a string', 'server:\n  port: 3000\n'],
  ['a number', 42],
  ['an array', [{ server: {} }]],
])('a body that is %s is answered with what to send instead', async (_label, body) => {
  const res = createMockResponse();

  await validateCandidateConfiguration({ body } as never, res);

  expect(res.status).toHaveBeenCalledWith(200);
  expect(res.json).toHaveBeenCalledWith(
    expect.objectContaining({
      valid: false,
      errors: [{ path: 'document', envKey: 'DD_CONFIG_FILE', message: NOT_AN_OBJECT }],
    }),
  );
});
