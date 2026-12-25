import { fc, test as fcTest } from '@fast-check/vitest';
import { describe, expect, it } from 'vitest';
import { parseScannerJson } from './scanner-json.js';

const LABEL = 'Trivy';
const ENV_VAR = 'DD_SECURITY_TRIVY_MAXOUTPUT';

const parse = (output: string) => parseScannerJson(output, LABEL, ENV_VAR);

function expectDocumentedError(output: string): void {
  let thrown: unknown;
  try {
    parse(output);
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(Error);
  const { message, name } = thrown as Error;
  expect(name).toBe('Error');
  expect(message).toContain(`${LABEL} output was incomplete or not valid JSON`);
  expect(message).toContain(`(${Buffer.byteLength(output, 'utf8')} bytes received)`);
  expect(message).toContain(ENV_VAR);
}

// Only an object or array: a cut number such as "1" of "12" is still valid JSON.
const report = fc.oneof(
  fc.array(fc.jsonValue(), { maxLength: 6 }),
  fc.dictionary(fc.string({ maxLength: 12 }), fc.jsonValue(), { maxKeys: 6 }),
);

describe('scanner JSON parsing fuzz tests', () => {
  it('keeps the documented failure', () => {
    expectDocumentedError('{"Results":[');
  });

  fcTest.prop([report])('a whole report parses to what was written', (value) => {
    const output = JSON.stringify(value);
    expect(parse(output)).toEqual(JSON.parse(output));
  });

  fcTest.prop([report, fc.nat()])(
    'a report cut anywhere is an error, never a partial result',
    (value, cut) => {
      const output = JSON.stringify(value);
      expectDocumentedError(output.slice(0, cut % output.length));
    },
  );

  fcTest.prop([
    fc.oneof(
      fc.string({ unit: 'binary', maxLength: 300 }),
      fc.json(),
      fc.tuple(fc.json(), fc.string({ maxLength: 20 })).map((parts) => parts.join('')),
      fc.nat({ max: 50_000 }).map((depth) => '['.repeat(depth)),
    ),
  ])('any output either parses or gives the documented error', (output) => {
    let parsed: unknown;
    try {
      parsed = parse(output);
    } catch {
      expectDocumentedError(output);
      return;
    }
    expect(parsed).toEqual(JSON.parse(output));
  });
});
