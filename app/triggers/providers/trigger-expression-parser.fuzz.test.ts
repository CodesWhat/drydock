import { fc, test as fcTest } from '@fast-check/vitest';
import { describe, expect, it } from 'vitest';
import type { Container } from '../../model/container.js';
import { renderBatch, renderSimple, renderTemplate } from './trigger-expression-parser.js';

const prototypeKeysBefore = Object.getOwnPropertyNames(Object.prototype).sort();

const PATHS = [
  'container.name',
  'container.image.tag.value',
  'container.updateKind.kind',
  'container.updateKind.localValue',
  'event.agentName',
  'missing.path',
  'currentTag',
  'container.__proto__',
  'container.constructor',
  'container.name.constructor',
  'constructor.prototype',
  '__proto__.polluted',
];
const METHODS = [
  'substring',
  'slice',
  'toLowerCase',
  'toUpperCase',
  'trim',
  'replace',
  'split',
  'indexOf',
  'startsWith',
  'includes',
  'charAt',
  'padStart',
  'padEnd',
  'repeat',
  'toString',
  'constructor',
  'valueOf',
  'bind',
];

const smallInt = fc.oneof(fc.integer({ min: -3, max: 40 }), fc.constantFrom(1e6, -1e9, 2 ** 31));
const literal = fc.oneof(
  fc.stringMatching(/^[a-zA-Z0-9 :._-]{0,12}$/).map((s) => `"${s}"`),
  fc.stringMatching(/^[a-zA-Z0-9 :._-]{0,12}$/).map((s) => `'${s}'`),
  smallInt.map(String),
);
const operand: fc.Arbitrary<string> = fc.oneof(fc.constantFrom(...PATHS), literal);
const methodCall = fc
  .tuple(
    fc.constantFrom('container.name', 'container.image.tag.value', 'currentTag', 'event'),
    fc.constantFrom(...METHODS),
    fc.array(operand, { maxLength: 3 }),
  )
  .map(([target, method, args]) => `${target}.${method}(${args.join(', ')})`);
const expression: fc.Arbitrary<string> = fc.letrec((tie) => ({
  expr: fc.oneof(
    { depthSize: 'small' },
    operand,
    methodCall,
    fc.tuple(tie('expr'), tie('expr')).map(([a, b]) => `${a} + ${b}`),
    fc.tuple(tie('expr'), tie('expr')).map(([a, b]) => `${a} && ${b}`),
    fc.tuple(tie('expr'), tie('expr'), tie('expr')).map(([c, a, b]) => `${c} ? ${a} : ${b}`),
  ),
})).expr as fc.Arbitrary<string>;
const template = fc
  .array(
    fc.oneof(
      fc.string({ maxLength: 10 }),
      expression.map((expr) => `\${${expr}}`),
    ),
    { maxLength: 5 },
  )
  .map((parts) => parts.join(''));

function makeVars() {
  return {
    container: {
      name: 'web-app',
      image: { tag: { value: '1.2.3' } },
      updateKind: { kind: 'tag', localValue: '1.2.3', remoteValue: '1.2.4' },
    },
    event: { agentName: 'edge-1' },
    currentTag: '1.2.3',
  };
}

describe('trigger template fuzz tests', () => {
  it('renders a property path and a ternary', () => {
    expect(renderTemplate('${container.name}', makeVars())).toBe('web-app');
    expect(renderTemplate('${currentTag ? "yes" : "no"}', makeVars())).toBe('yes');
  });

  fcTest.prop([fc.string({ unit: 'binary', maxLength: 300 })])(
    'renderTemplate never throws on arbitrary template text',
    (text) => {
      expect(typeof renderTemplate(text, makeVars())).toBe('string');
    },
  );

  fcTest.prop([template])(
    'renderTemplate never throws on well-formed expressions, including hostile arguments',
    (text) => {
      expect(typeof renderTemplate(text, makeVars())).toBe('string');
      expect(Object.getOwnPropertyNames(Object.prototype).sort()).toEqual(prototypeKeysBefore);
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    },
  );

  fcTest.prop([fc.string({ maxLength: 200 }).filter((text) => !text.includes('${'))])(
    'text without an expression is returned unchanged',
    (text) => {
      expect(renderTemplate(text, makeVars())).toBe(text);
    },
  );

  fcTest.prop([fc.option(fc.constant(undefined), { nil: undefined })])(
    'an undefined template renders as an empty string',
    (value) => {
      expect(renderTemplate(value, makeVars())).toBe('');
    },
  );

  fcTest.prop([
    fc.stringMatching(/^[a-zA-Z0-9 :._-]{0,16}$/),
    fc.stringMatching(/^[a-zA-Z0-9 :._-]{0,16}$/),
  ])('concatenation and string literals round-trip', (left, right) => {
    expect(renderTemplate(`\${"${left}" + '${right}'}`, makeVars())).toBe(`${left}${right}`);
    expect(renderTemplate(`\${"${left}"}`, makeVars())).toBe(left);
  });

  fcTest.prop([fc.stringMatching(/^[A-Za-z0-9._-]{1,20}$/)])(
    'a value reached through a property path is rendered verbatim',
    (name) => {
      const vars = { container: { name } };
      expect(renderTemplate('${container.name}', vars)).toBe(name);
      expect(renderTemplate('${container.name.toUpperCase()}', vars)).toBe(name.toUpperCase());
      expect(renderTemplate('${container.name.toLowerCase()}', vars)).toBe(name.toLowerCase());
    },
  );

  fcTest.prop([
    fc.constantFrom('__proto__', 'constructor', 'prototype'),
    fc.constantFrom('', '.name', '.polluted', '.constructor', '.prototype.polluted'),
  ])('forbidden property segments never resolve to anything', (segment, tail) => {
    expect(renderTemplate(`\${container.${segment}${tail}}`, makeVars())).toBe('');
    expect(renderTemplate(`\${${segment}${tail}}`, makeVars())).toBe('');
    expect(renderTemplate(`\${container.name.${segment}${tail}}`, makeVars())).toBe('');
    expect(Object.getOwnPropertyNames(Object.prototype).sort()).toEqual(prototypeKeysBefore);
  });

  fcTest.prop([fc.constantFrom('constructor', 'valueOf', 'bind', 'call', 'apply', 'concat', 'at')])(
    'methods outside the allow list render as an empty string',
    (method) => {
      expect(renderTemplate(`\${container.name.${method}("x")}`, makeVars())).toBe('');
    },
  );

  fcTest.prop([fc.anything(), template])(
    'renderSimple and renderBatch tolerate arbitrary container-shaped objects',
    (container, text) => {
      const asContainer = (
        container !== null && typeof container === 'object' ? container : {}
      ) as Container;
      expect(typeof renderSimple(text, asContainer)).toBe('string');
      expect(typeof renderBatch(text, [asContainer, asContainer])).toBe('string');
    },
  );
});
