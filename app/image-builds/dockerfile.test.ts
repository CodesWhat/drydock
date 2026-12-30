import { findExternalImages, findStepLines, parseDockerfile } from './dockerfile.js';

const dockerfile = [
  '# syntax=docker/dockerfile:1',
  '',
  'ARG VERSION=3.24',
  'ARG REPO="alpine"',
  'ARG UNSET',
  'FROM --platform=linux/amd64 ${REPO}:$VERSION AS base',
  'run echo one \\',
  '  # a comment',
  '  two',
  'COPY <<EOF /file',
  'FROM not-an-instruction',
  'EOF',
  'FROM scratch',
  'COPY --from=base /a /a',
  'COPY --from=0 /a /b',
  'COPY --chown=1 --from=nginx:1 /c /c',
  'COPY --from=${UNSET} /d /d',
  'FROM $UNSET',
  'FROM ${MISSING:-busybox}',
  'FROM Base',
  'COPY x y',
  'RUN echo same',
  'RUN echo same',
].join('\n');

describe('Dockerfile reader', () => {
  const instructions = parseDockerfile(dockerfile);

  test('joins continuations, drops comments and skips heredoc bodies', () => {
    expect(instructions[4]).toEqual({
      keyword: 'RUN',
      args: 'echo one two',
      lines: { start: 7, end: 9 },
    });
    expect(instructions[5]).toEqual({
      keyword: 'COPY',
      args: '<<EOF /file',
      lines: { start: 10, end: 12 },
    });
    expect(instructions.map((instruction) => instruction.keyword)).not.toContain('NOT-AN');
  });

  test('honors the backtick escape directive', () => {
    expect(parseDockerfile('# escape=`\nRUN a `\n  b')).toEqual([
      { keyword: 'RUN', args: 'a b', lines: { start: 2, end: 3 } },
    ]);
  });

  test('ignores other directives, an unterminated heredoc and a trailing escape', () => {
    expect(parseDockerfile('# escape=x\nRUN <<-END\nbody')[0].lines).toEqual({ start: 2, end: 3 });
    expect(parseDockerfile('RUN a \\')).toEqual([
      { keyword: 'RUN', args: 'a \\', lines: { start: 1, end: 1 } },
    ]);
    expect(parseDockerfile('RUN a \\\n# only comment')[0].args).toBe('a # only comment');
    expect(parseDockerfile('VOLUME')).toEqual([
      { keyword: 'VOLUME', args: '', lines: { start: 1, end: 1 } },
    ]);
  });

  test.each([
    ['[base 2/2] RUN echo one two', { start: 7, end: 9 }],
    ['Step 5/9 : RUN echo one two', { start: 7, end: 9 }],
    ['[stage-1 2/3] copy x y', { start: 21, end: 21 }],
    ['RUN echo same', null],
    ['RUN echo absent', null],
    ['RUN', null],
    ['[internal] load metadata for docker.io/library/alpine', null],
    ['', null],
  ])('finds the lines of %j', (name, lines) => {
    expect(findStepLines(instructions, name)).toEqual(lines);
  });

  test('lists external images and leaves out stages, scratch and unresolved names', () => {
    expect(findExternalImages(instructions)).toEqual(['alpine:3.24', 'nginx:1', 'busybox']);
  });

  test('takes build args over defaults', () => {
    expect(
      findExternalImages(parseDockerfile('ARG V=1\nFROM a:$V\nARG V=9\nFROM b:$V\nFROM'), {
        V: '2',
      }),
    ).toEqual(['a:2', 'b:2']);
  });
});
