import { fc, test as fcTest } from '@fast-check/vitest';
import { describe, expect, it } from 'vitest';
import yaml from 'yaml';
import {
  updateComposeServiceImageInText,
  updateComposeServiceImagesInText,
} from './ComposeFileParser.js';
import { extractComposeIncludePaths } from './ComposeIncludes.js';

const prototypeKeysBefore = Object.getOwnPropertyNames(Object.prototype).sort();

const serviceName = fc.stringMatching(/^[a-z][a-z0-9_-]{0,8}$/).map((name) => `svc-${name}`);
const imageRef = fc
  .tuple(
    fc.option(fc.constantFrom('ghcr.io', 'registry.example.com:5000', 'quay.io'), {
      nil: undefined,
    }),
    fc.stringMatching(/^[a-z0-9]{1,8}(\/[a-z0-9]{1,8}){0,2}$/),
    fc.stringMatching(/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,12}$/),
    fc.option(
      fc.stringMatching(/^[0-9a-f]{64}$/).map((hex) => `sha256:${hex}`),
      { nil: undefined },
    ),
  )
  .map(([host, path, tag, digest]) => {
    const base = `${host === undefined ? '' : `${host}/`}${path}:${tag}`;
    return digest === undefined ? base : `${base}@${digest}`;
  });

interface ServiceSpec {
  name: string;
  image: string | undefined;
  quote: 'plain' | 'single' | 'double';
  comment: boolean;
  extraKeys: string[];
}

const serviceSpec: fc.Arbitrary<ServiceSpec> = fc.record({
  name: serviceName,
  image: fc.option(imageRef, { nil: undefined }),
  quote: fc.constantFrom('plain', 'single', 'double'),
  comment: fc.boolean(),
  extraKeys: fc.subarray(['restart: always', 'tty: true', 'hostname: box'], { maxLength: 3 }),
});

const composeSpec = fc.record({
  services: fc.uniqueArray(serviceSpec, {
    minLength: 1,
    maxLength: 5,
    selector: (spec) => spec.name,
  }),
  indent: fc.constantFrom(2, 4),
  newline: fc.constantFrom('\n', '\r\n'),
  header: fc.boolean(),
  imageFirst: fc.boolean(),
});
type ComposeSpec = typeof composeSpec extends fc.Arbitrary<infer T> ? T : never;

function renderImage(image: string, quote: ServiceSpec['quote']): string {
  if (quote === 'single') return `'${image.replaceAll("'", "''")}'`;
  if (quote === 'double') return JSON.stringify(image);
  return image;
}

function renderCompose(spec: ComposeSpec): string {
  const pad = ' '.repeat(spec.indent);
  const lines: string[] = [];
  if (spec.header) lines.push('# compose file header comment', 'name: fuzz');
  lines.push('services:');
  for (const service of spec.services) {
    lines.push(`${pad}${service.name}:${service.comment ? ' # service comment' : ''}`);
    const body = service.extraKeys.map((key) => `${pad}${pad}${key}`);
    if (service.image !== undefined) {
      const imageLine = `${pad}${pad}image: ${renderImage(service.image, service.quote)}${service.comment ? ' # pinned' : ''}`;
      if (spec.imageFirst) body.unshift(imageLine);
      else body.push(imageLine);
    }
    if (body.length === 0) body.push(`${pad}${pad}tty: false`);
    lines.push(...body);
  }
  lines.push('volumes: {}');
  return `${lines.join(spec.newline)}${spec.newline}`;
}

function parseImages(text: string): Record<string, unknown> {
  const parsed = yaml.parse(text) as { services: Record<string, { image?: unknown }> };
  return Object.fromEntries(
    Object.entries(parsed.services).map(([name, service]) => [name, service.image]),
  );
}

// The parser documents its own failures as "Unable to ..." errors and passes
// yaml parse errors through. Anything else is an undocumented throw.
function expectDocumentedComposeError(error: unknown) {
  expect(error).toBeInstanceOf(Error);
  const { name, message } = error as Error;
  expect(name.startsWith('YAML') || /^Unable to /.test(message), `${name}: ${message}`).toBe(true);
}

describe('compose parse and rewrite fuzz tests', () => {
  it('rewrites a single service image and keeps comments', () => {
    const text = 'services:\n  web:\n    image: nginx:1 # pinned\n  db:\n    image: pg:1\n';
    expect(updateComposeServiceImageInText(text, 'web', 'nginx:2')).toBe(
      'services:\n  web:\n    image: nginx:2 # pinned\n  db:\n    image: pg:1\n',
    );
  });

  fcTest.prop([
    composeSpec,
    fc.array(imageRef, { minLength: 5, maxLength: 5 }),
    fc.array(fc.boolean(), { minLength: 5, maxLength: 5 }),
  ])(
    'batched rewrites change exactly the selected services and nothing else',
    (spec, newImages, selected) => {
      const text = renderCompose(spec);
      const before = yaml.parse(text);
      const updates = new Map<string, string>();
      spec.services.forEach((service, index) => {
        if (selected[index]) updates.set(service.name, newImages[index]);
      });

      const updated = updateComposeServiceImagesInText(text, updates);
      const after = yaml.parse(updated);

      const expected = structuredClone(before);
      for (const [name, image] of updates) expected.services[name].image = image;
      expect(after).toEqual(expected);
      expect(parseImages(updated)).toEqual({
        ...parseImages(text),
        ...Object.fromEntries(updates),
      });
      expect(updated.includes('\r\n')).toBe(text.includes('\r\n'));
      if (spec.header) {
        expect(updated.startsWith('# compose file header comment')).toBe(true);
      }
    },
  );

  fcTest.prop([composeSpec, fc.array(imageRef, { minLength: 5, maxLength: 5 })])(
    'rewriting every service image and then restoring the originals gives back the original text',
    (spec, newImages) => {
      fc.pre(spec.services.every((service) => service.image !== undefined));
      const text = renderCompose(spec);
      const forward = new Map(spec.services.map((s, i) => [s.name, newImages[i]]));
      const backward = new Map(spec.services.map((s) => [s.name, s.image as string]));
      const updated = updateComposeServiceImagesInText(text, forward);
      expect(updateComposeServiceImagesInText(updated, backward)).toBe(text);
    },
  );

  fcTest.prop([composeSpec, imageRef, fc.nat()])(
    'a single-service rewrite agrees with the batched rewrite',
    (spec, newImage, pick) => {
      const text = renderCompose(spec);
      const target = spec.services[pick % spec.services.length].name;
      expect(updateComposeServiceImageInText(text, target, newImage)).toBe(
        updateComposeServiceImagesInText(text, new Map([[target, newImage]])),
      );
    },
  );

  fcTest.prop([composeSpec, serviceName, imageRef])(
    'rewriting a service that does not exist throws a plain Error and leaves the input alone',
    (spec, missing, newImage) => {
      fc.pre(!spec.services.some((service) => service.name === missing));
      const text = renderCompose(spec);
      expect(() => updateComposeServiceImageInText(text, missing, newImage)).toThrow(
        /Unable to locate compose service/,
      );
    },
  );

  fcTest.prop([
    fc.string({ unit: 'binary', maxLength: 300 }),
    fc.string({ maxLength: 20 }),
    fc.string({ maxLength: 40 }),
  ])(
    'arbitrary text either rewrites or throws an Error, never anything else',
    (text, service, image) => {
      try {
        const updated = updateComposeServiceImageInText(text, service, image);
        expect(typeof updated).toBe('string');
      } catch (error) {
        expectDocumentedComposeError(error);
      }
      expect(Object.getOwnPropertyNames(Object.prototype).sort()).toEqual(prototypeKeysBefore);
    },
  );

  fcTest.prop([fc.constantFrom('__proto__', 'constructor', 'prototype', 'toString'), imageRef])(
    'hostile service names are handled without touching Object.prototype',
    (name, image) => {
      const text = `services:\n  ${name}:\n    image: nginx:1\n  other:\n    image: nginx:2\n    __proto__:\n      polluted: true\n`;
      let updated: string | undefined;
      try {
        updated = updateComposeServiceImageInText(text, name, image);
      } catch (error) {
        expectDocumentedComposeError(error);
      }
      if (updated !== undefined) {
        expect(yaml.parse(updated).services.other.image).toBe('nginx:2');
      }
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
      expect(Object.getOwnPropertyNames(Object.prototype).sort()).toEqual(prototypeKeysBefore);
    },
  );

  fcTest.prop([fc.anything()])(
    'extractComposeIncludePaths never throws and returns trimmed strings',
    (compose) => {
      const paths = extractComposeIncludePaths(compose);
      expect(Array.isArray(paths)).toBe(true);
      for (const includePath of paths) {
        expect(typeof includePath).toBe('string');
        expect(includePath).toBe(includePath.trim());
        expect(includePath.length).toBeGreaterThan(0);
      }
    },
  );

  fcTest.prop([fc.array(fc.stringMatching(/^[a-z]{1,8}\.ya?ml$/), { maxLength: 5 })])(
    'extractComposeIncludePaths reads the short, long and list forms identically',
    (files) => {
      expect(extractComposeIncludePaths({ include: files })).toEqual(files);
      expect(extractComposeIncludePaths({ include: files.map((path) => ({ path })) })).toEqual(
        files,
      );
      expect(extractComposeIncludePaths({ include: [{ path: files }] })).toEqual(files);
    },
  );
});
