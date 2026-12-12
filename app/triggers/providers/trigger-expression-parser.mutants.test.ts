import { renderSimple, renderTemplate } from './trigger-expression-parser.js';

const baseContainer = {
  id: 'c1',
  name: 'demo',
  watcher: 'local',
  updateKind: { kind: 'tag', localValue: '1.0.0', remoteValue: '1.1.0', semverDiff: 'minor' },
  result: { suggestedTag: '1.2.3' },
};

describe('identifier and property path validation', () => {
  test('rejects segments that start with a digit', () => {
    expect(renderTemplate('${1a}', { '1a': 'leaked' })).toBe('');
    expect(renderTemplate('${a.1b}', { a: { '1b': 'leaked' } })).toBe('');
  });

  test('rejects segments with trailing characters after a valid identifier', () => {
    expect(renderTemplate('${a-b}', { 'a-b': 'leaked' })).toBe('');
    expect(renderTemplate('${a b}', { 'a b': 'leaked' })).toBe('');
    expect(renderTemplate('${a.b-c}', { a: { 'b-c': 'leaked' } })).toBe('');
  });

  test('still resolves plain identifiers, underscores and digits after the first character', () => {
    expect(renderTemplate('${_a1.b_2}', { _a1: { b_2: 'ok' } })).toBe('ok');
  });

  test('a missing receiver does not fall through to Object.prototype members', () => {
    // A nullish segment must stop the walk. Walking on from {} would hand back
    // Object.prototype.toString, which is truthy.
    expect(renderSimple('${container.none.toString ? "yes" : "no"}', baseContainer as any)).toBe(
      'no',
    );
    expect(renderSimple('${container.none.hasOwnProperty && "yes"}', baseContainer as any)).toBe(
      '',
    );
  });
});

describe('method call parsing', () => {
  test('a closing parenthesis without an opening one is not a method call', () => {
    expect(renderSimple('${container.name.toUpperCase)}', baseContainer as any)).toBe('');
    expect(renderTemplate('${a.b.toUpperCase)}', { a: { b: 'x' } })).toBe('');
  });

  test('a stray closing parenthesis inside the arguments is not a method call', () => {
    expect(renderSimple('${container.name.toUpperCase(1)2)}', baseContainer as any)).toBe('');
  });

  test('a method call needs a dotted receiver', () => {
    // Without a receiver the name would be split into a bogus "tri" receiver and "trim" method.
    expect(renderTemplate('${trim()}', { tri: ' a ' })).toBe('');
  });

  test('the receiver has to be a property path, not a literal', () => {
    expect(renderTemplate('${"  abc ".trim()}', {})).toBe('');
    expect(renderTemplate("${'  abc '.trim()}", {})).toBe('');
  });

  test('methods outside the allow list render empty even when the value has them', () => {
    expect(renderSimple('${container.name.concat("x")}', baseContainer as any)).toBe('');
    expect(renderSimple('${container.name.at(0)}', baseContainer as any)).toBe('');
    expect(renderSimple('${container.name.normalize()}', baseContainer as any)).toBe('');
  });

  test('allow-listed methods run', () => {
    expect(renderSimple('${container.name.toUpperCase()}', baseContainer as any)).toBe('DEMO');
    expect(renderSimple('${container.name.slice(1, 3)}', baseContainer as any)).toBe('em');
  });

  test('whitespace-only arguments are treated as no arguments', () => {
    // indexOf() searches for "undefined"; indexOf("") would answer 0.
    expect(renderSimple('${container.name.indexOf( )}', baseContainer as any)).toBe('-1');
    expect(renderSimple('${container.name.includes(   )}', baseContainer as any)).toBe('false');
  });

  test('an argument that cannot be evaluated is passed as an empty string', () => {
    // An unsupported argument expression evaluates to "", not undefined.
    expect(renderTemplate('${x.indexOf(a-b)}', { x: 'demo' })).toBe('0');
  });

  test('arguments are split on top-level commas only', () => {
    expect(renderTemplate('${x.replace("a,b", "-")}', { x: 'a,b,c' })).toBe('-,c');
    expect(renderTemplate('${x.padStart(5, "0")}', { x: '7' })).toBe('00007');
  });
});

describe('string literals', () => {
  test('unescapes an escaped single quote inside a single-quoted literal', () => {
    expect(renderTemplate("${'it\\'s'}", {})).toBe("it's");
  });

  test('unescapes an escaped double quote inside a double-quoted literal', () => {
    expect(renderTemplate('${"say \\"hi\\""}', {})).toBe('say "hi"');
  });

  test('an escaped quote does not end the literal for operator scanning', () => {
    // If the backslash did not protect the quote, the "+" would split the literal in two.
    expect(renderTemplate('${"a\\"+b"}', {})).toBe('a"+b');
    expect(renderTemplate("${'a\\'?b:c'}", {})).toBe("a'?b:c");
    expect(renderTemplate('${"a\\"&&b"}', {})).toBe('a"&&b');
  });

  test('scanning continues past an escaped character', () => {
    expect(renderTemplate('${"a\\"b" + "c"}', {})).toBe('a"bc');
    expect(renderTemplate('${c ? "a\\"b" : "z"}', { c: true })).toBe('a"b');
  });

  test('operators inside quotes are not operators', () => {
    expect(renderTemplate('${"a+b"}', {})).toBe('a+b');
    expect(renderTemplate("${'a&&b'}", {})).toBe('a&&b');
    expect(renderTemplate('${"a?b:c"}', {})).toBe('a?b:c');
    expect(renderTemplate('${"a" + "+" + "b"}', {})).toBe('a+b');
  });
});

describe('concatenation', () => {
  test('a doubled plus is not an operator on its own', () => {
    expect(renderTemplate('${a++b}', { a: 'x', b: 'y' })).toBe('xy');
  });

  test('a leading plus is not a concatenation', () => {
    expect(renderTemplate('${+a}', { a: 'x' })).toBe('');
    expect(renderTemplate('${  +a}', { a: 'x' })).toBe('');
    expect(renderTemplate('${+5}', {})).toBe('');
  });

  test('a plus after a token concatenates', () => {
    expect(renderTemplate('${a + b}', { a: 'x', b: 'y' })).toBe('xy');
    expect(renderTemplate('${a + -5}', { a: 'x' })).toBe('x-5');
  });

  test('a plus inside parentheses belongs to the method arguments', () => {
    expect(renderTemplate('${x.indexOf(a + b)}', { x: 'hello', a: 'l', b: 'l' })).toBe('2');
    expect(renderTemplate('${x.slice(a + b)}', { x: 'hello', a: '1', b: '' })).toBe('ello');
  });
});

describe('ternary', () => {
  test('a colon without a question mark is not a ternary', () => {
    expect(renderTemplate('${a:"x"}', { a: '' })).toBe('');
    expect(renderTemplate('${a : b}', { a: '', b: 'B' })).toBe('');
  });

  test('a question mark without a colon renders empty for a falsy condition', () => {
    expect(renderSimple('${container.missing ? "yes"}', baseContainer as any)).toBe('');
    expect(renderTemplate('${a ? "yes"}', { a: '' })).toBe('');
  });

  test('a single-character condition still splits at index one', () => {
    expect(renderTemplate('${a?"y":"n"}', { a: true })).toBe('y');
    expect(renderTemplate('${a?"y":"n"}', { a: false })).toBe('n');
  });

  test('a single-character consequent still splits at index one', () => {
    expect(renderTemplate('${a?b:c}', { a: true, b: 'B', c: 'C' })).toBe('B');
    expect(renderTemplate('${a?b:c}', { a: false, b: 'B', c: 'C' })).toBe('C');
  });

  test('a ternary inside method arguments is evaluated by the method', () => {
    expect(renderTemplate('${x.slice(a ? 1 : 2)}', { x: 'hello', a: true })).toBe('ello');
    expect(renderTemplate('${x.slice(a ? 1 : 2)}', { x: 'hello', a: false })).toBe('llo');
  });
});

describe('number rendering', () => {
  test('non-finite numbers render as their JS names, not JSON null', () => {
    expect(renderTemplate('${n}', { n: Number.NaN })).toBe('NaN');
    expect(renderTemplate('${n}', { n: Number.POSITIVE_INFINITY })).toBe('Infinity');
    expect(renderTemplate('${n}', { n: Number.NEGATIVE_INFINITY })).toBe('-Infinity');
    expect(renderTemplate('${n + "!"}', { n: Number.NaN })).toBe('NaN!');
  });

  test('booleans, bigints and symbols render through String()', () => {
    expect(renderTemplate('${t}-${f}', { t: true, f: false })).toBe('true-false');
    expect(renderTemplate('${b}', { b: 12n })).toBe('12');
    expect(renderTemplate('${s}', { s: Symbol('x') })).toBe('Symbol(x)');
  });
});

describe('method allow-list', () => {
  test('a real string method outside the allow-list renders empty', () => {
    expect(renderTemplate('${s.anchor("x")}', { s: 'abc' })).toBe('');
    expect(renderTemplate('${s.big()}', { s: 'abc' })).toBe('');
    expect(renderTemplate('${s.toUpperCase()}', { s: 'abc' })).toBe('ABC');
  });
});

describe('renderSimple variables', () => {
  test('uses the notification event only when it is an object', () => {
    expect(
      renderSimple('${event.type}', { ...baseContainer, notificationEvent: { type: 'u' } } as any),
    ).toBe('u');
    expect(
      renderSimple('${event.length}', { ...baseContainer, notificationEvent: 'abc' } as any),
    ).toBe('');
    expect(renderSimple('${event.length}', { ...baseContainer, notificationEvent: 7 } as any)).toBe(
      '',
    );
  });

  test('falls back to an empty object when there is no usable event', () => {
    expect(renderSimple('${event}', baseContainer as any)).toBe('{}');
    expect(renderSimple('${event}', { ...baseContainer, notificationEvent: null } as any)).toBe(
      '{}',
    );
    expect(renderSimple('${event}', { ...baseContainer, notificationEvent: '' } as any)).toBe('{}');
    expect(renderSimple('${event}', { ...baseContainer, notificationEvent: 0 } as any)).toBe('{}');
  });

  test('a container without a result renders empty result variables', () => {
    expect(
      renderSimple('[${releaseNotes}][${suggestedTag}]', { id: 'c1', name: 'demo' } as any),
    ).toBe('[][]');
  });

  test('suggestedTag falls back to the result tag', () => {
    expect(
      renderSimple('${suggestedTag}', { ...baseContainer, result: { tag: '2.0.0' } } as any),
    ).toBe('2.0.0');
    expect(
      renderSimple('${suggestedTag}', {
        ...baseContainer,
        result: { tag: '2.0.0', suggestedTag: '3.0.0' },
      } as any),
    ).toBe('3.0.0');
  });

  test('currentTag survives a container whose image has no tag or no image at all', () => {
    expect(renderSimple('[${currentTag}]', { ...baseContainer, image: {} } as any)).toBe('[]');
    expect(renderSimple('[${currentTag}]', baseContainer as any)).toBe('[]');
    expect(
      renderSimple('[${currentTag}]', {
        ...baseContainer,
        image: { tag: { value: '1.0.0' } },
      } as any),
    ).toBe('[1.0.0]');
  });
});
