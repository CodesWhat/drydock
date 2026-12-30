import { LineAssembler, Redactor, splitByBytes, stripControls, stripSequences } from './text.js';

const ESC = '\u001b';

describe('image build text', () => {
  test('removes terminal sequences and control characters', () => {
    const noisy = `${ESC}[31mred${ESC}[0m ${ESC}]0;title\u0007${ESC}Pdcs${ESC}\\${ESC}c ok\u0008\u009b\u202e\ttab`;

    expect(stripControls(stripSequences(noisy))).toBe('red  ok\ttab');
  });

  test('keeps unfinished strings and removes complete controls in the same chunk', () => {
    const pending = `${ESC}Pdata`.repeat(2000);
    expect(stripSequences(`ok${ESC}Xmessage${ESC}\\${pending}${ESC}[31mend`)).toBe(
      `ok${pending}end`,
    );
  });

  test('leaves an unfinished sequence for the next chunk', () => {
    expect(stripSequences(`a${ESC}[3`)).toBe(`a${ESC}[3`);
  });

  test('redacts values of four characters or more, their lines and encoded forms', () => {
    const redactor = new Redactor(['hunter2!', 'abc', 'line one\nxy\nline three', 'a b"c']);

    expect(redactor.redact('pw=hunter2! abc')).toBe('pw=[redacted] abc');
    expect(redactor.redact('got line one and line three, xy')).toBe(
      'got [redacted] and [redacted], xy',
    );
    expect(redactor.redact('q=a%20b%22c j=a b\\"c')).toBe('q=[redacted] j=[redacted]');
  });

  test('merges overlapping matches and keeps separate ones apart', () => {
    const redactor = new Redactor(['abcd', 'cdef']);

    expect(redactor.redact('xabcdefx abcd-cdef')).toBe('x[redacted]x [redacted]-[redacted]');
    expect(redactor.redact('nothing here')).toBe('nothing here');
  });

  test('cleans escapes before matching, so colored output is still redacted', () => {
    expect(new Redactor(['secretvalue']).clean(`secret${ESC}[1mvalue`)).toBe('[redacted]');
  });

  test('splits long text by bytes without breaking a character', () => {
    expect(splitByBytes('abc', 8)).toEqual(['abc']);
    expect(splitByBytes('éééé', 3)).toEqual(['é', 'é', 'é', 'é']);
    expect(splitByBytes('aaaaa', 2)).toEqual(['aa', 'aa', 'a']);
  });
});

describe('image build line assembler', () => {
  test('joins chunks into lines and treats carriage returns as breaks', () => {
    const assembler = new LineAssembler(new Redactor());

    expect(assembler.push('hel')).toEqual([]);
    expect(assembler.push('lo\r')).toEqual(['hello']);
    expect(assembler.push('\nworld\r\n\nfifty%\rdone')).toEqual(['world', '', 'fifty%']);
    expect(assembler.end()).toEqual(['done']);
    expect(assembler.end()).toEqual([]);
  });

  test('redacts a value split across chunks', () => {
    const assembler = new LineAssembler(new Redactor(['hunter2!']));

    expect(assembler.push('a hunt')).toEqual([]);
    expect(assembler.push('er2! b\n')).toEqual(['a [redacted] b']);
  });

  test('keeps a multi-byte character split across chunks and ignores an empty chunk', () => {
    const assembler = new LineAssembler(new Redactor());
    const bytes = Buffer.from('é\n');

    expect(assembler.push(bytes.subarray(0, 1))).toEqual([]);
    expect(assembler.push(bytes.subarray(1))).toEqual(['é']);
  });

  test('never emits part of a value from a line too long to wait for', () => {
    const value = `SECRET-${'s'.repeat(100)}`;
    const assembler = new LineAssembler(new Redactor([value]), 100);
    const text = `${'a'.repeat(150)}${value}${'b'.repeat(150)}${value}\n`;

    const lines: string[] = [];
    for (let at = 0; at < text.length; at += 7) {
      lines.push(...assembler.push(text.slice(at, at + 7)));
    }
    lines.push(...assembler.end());
    const output = lines.join('');

    expect(output).toBe(`${'a'.repeat(150)}[redacted]${'b'.repeat(150)}[redacted]`);
    expect(lines.every((line) => Buffer.byteLength(line) <= 100)).toBe(true);
  });

  test('emits nothing while a long line is all held back', () => {
    const value = `begin-${'v'.repeat(500)}-end`;
    const assembler = new LineAssembler(new Redactor([value]), 10);

    expect(assembler.push(value + value)).toEqual([]);
    expect(assembler.end().join('')).toBe('[redacted][redacted]');
  });
});
