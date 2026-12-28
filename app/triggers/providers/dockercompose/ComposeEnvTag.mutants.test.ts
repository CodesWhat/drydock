import {
  extractImageTag,
  parseComposeEnvEntries,
  refuseDigestOnlyEnvTagUpdate,
  replaceComposeEnvValue,
  resolveComposeEnvTagUpdate,
  resolveContainedComposeEnvFile,
} from './ComposeEnvTag.js';

const ENV_FILE = '/stack/.env';

function resolveWith(composeDocuments: unknown[], envText = 'TAG=1\n') {
  return resolveComposeEnvTagUpdate(
    { composeDocuments, service: 'app', newTag: '2', envFile: ENV_FILE, processEnv: {} },
    { readFile: async () => envText, access: async () => undefined },
  );
}

const APP = { services: { app: { image: 'repo:${TAG}' } } };

describe('extractImageTag separators', () => {
  test('skips a $$ escape so a colon after it still separates the tag', () => {
    expect(extractImageTag('repo/$${a:b}')).toBe('b}');
  });

  test('skips a ${...} group so a colon inside it is not a separator', () => {
    expect(extractImageTag('repo/${A:-x}')).toBeUndefined();
  });

  test('resumes after the closing brace of a group, not before it', () => {
    expect(extractImageTag('repo/${A:-x:}')).toBeUndefined();
  });

  test('keeps the first colon as the separator', () => {
    expect(extractImageTag('repo:a:b')).toBe('a:b');
  });

  test('accepts a separator at the very start of the reference', () => {
    expect(extractImageTag(':x')).toBe('x');
    expect(extractImageTag(':a:b')).toBe('a:b');
  });
});

describe('resolveComposeEnvTagUpdate document shapes', () => {
  test('a document with no services key is skipped', async () => {
    expect(await resolveWith([{}, APP])).toMatchObject({ ok: true, services: ['app'] });
  });

  test('a document whose services is null is skipped', async () => {
    expect(await resolveWith([{ services: null }, APP])).toMatchObject({
      ok: true,
      services: ['app'],
    });
  });

  test('a non-map services value that holds the variable counts as use outside the tag', async () => {
    const result = await resolveWith([APP, { services: '${TAG}' }]);

    expect(result).toMatchObject({ ok: false, code: 'variable-used-outside-image-tag' });
  });

  test('a service that is a plain string holding the variable counts as use outside the tag', async () => {
    const result = await resolveWith([{ services: { app: APP.services.app, weird: '${TAG}' } }]);

    expect(result).toMatchObject({ ok: false, code: 'variable-used-outside-image-tag' });
  });

  test('an image key nested under a non-services top-level key is still scanned', async () => {
    const result = await resolveWith([APP, { 'x-extra': { a: { image: '${TAG}' } } }]);

    expect(result).toMatchObject({ ok: false, code: 'variable-used-outside-image-tag' });
  });
});

describe('parseComposeEnvEntries edge cases', () => {
  test('decodes a carriage return escape in a double quoted value', () => {
    expect(parseComposeEnvEntries('A="x\\ry"')).toEqual([{ name: 'A', value: 'x\ry' }]);
  });

  test('ignores a line with a lone carriage return in the middle', () => {
    expect(parseComposeEnvEntries('A=b\rc\nB=1')).toEqual([{ name: 'B', value: '1' }]);
  });

  test('accepts several spaces after export', () => {
    expect(parseComposeEnvEntries('export   A=1')).toEqual([{ name: 'A', value: '1' }]);
  });

  test('reads an empty quoted value without swallowing the next line', () => {
    expect(parseComposeEnvEntries('A=""\nB="x"')).toEqual([
      { name: 'A', value: '' },
      { name: 'B', value: 'x' },
    ]);
    expect(parseComposeEnvEntries("A=''\nB=1")).toEqual([
      { name: 'A', value: '' },
      { name: 'B', value: '1' },
    ]);
  });

  test('flags text after an empty quoted value as unparseable', () => {
    expect(parseComposeEnvEntries('A="" junk')).toEqual([{ name: 'A', value: undefined }]);
  });

  test('accepts a comment after an empty quoted value', () => {
    expect(parseComposeEnvEntries('A="" # note')).toEqual([{ name: 'A', value: '' }]);
  });
});

describe('replaceComposeEnvValue edge cases', () => {
  test('replaces on the second line when the text starts with a newline', () => {
    expect(replaceComposeEnvValue('\nA=1', 'A', '2')).toBe('\nA=2');
    expect(replaceComposeEnvValue('\nB=1\nA=2', 'A', '3')).toBe('\nB=1\nA=3');
  });

  test('replaces on the first line of a file that starts with a blank CRLF line', () => {
    expect(replaceComposeEnvValue('\r\nA=1\r\n', 'A', '2')).toBe('\r\nA=2\r\n');
  });

  test('refuses text after the closing quote on the last line without a newline', () => {
    expect(replaceComposeEnvValue('A="x" j', 'A', '2')).toBeUndefined();
  });

  test('accepts a comment after the closing quote on the last line without a newline', () => {
    expect(replaceComposeEnvValue('A="x" #c', 'A', '2')).toBe('A="2" #c');
  });

  test('finds the variable after a closed quoted value of another key', () => {
    expect(replaceComposeEnvValue('B="x"\nA=1', 'A', '2')).toBe('B="x"\nA=2');
  });
});

describe('resolveContainedComposeEnvFile', () => {
  test('refuses the project directory parent itself', async () => {
    const io = {
      realpath: async (filePath: string) => (filePath === '/a/proj' ? '/a/proj' : '/a'),
      stat: async () => ({ isFile: () => true }),
    };

    const result = await resolveContainedComposeEnvFile('/a/proj', '..', io);

    expect(result).toMatchObject({ ok: false, code: 'env-file-outside-stack' });
  });
});

describe('refuseDigestOnlyEnvTagUpdate', () => {
  test('does not refuse when neither tag is known and the kind is not digest', () => {
    expect(refuseDigestOnlyEnvTagUpdate({ updateKind: 'tag' })).toBeUndefined();
  });

  test('words the whole refusal', () => {
    expect(refuseDigestOnlyEnvTagUpdate({ updateKind: 'digest', runningTag: '1.2.3' })).toEqual({
      ok: false,
      code: 'digest-update-not-stageable',
      reason:
        'This is a digest-only update: the tag stays 1.2.3 and only the image behind it changed, ' +
        'and an env file tag cannot express that, so nothing was staged. ' +
        'Pin the image by tag (for example 1.2.3 instead of a moving tag) so updates move the tag, ' +
        'or pull and recreate the service yourself.',
    });
  });
});
