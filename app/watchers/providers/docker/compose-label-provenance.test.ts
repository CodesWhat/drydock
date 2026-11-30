import {
  omitComposeLabelsMissingFrom,
  omitImageInheritedComposeLabels,
} from './compose-label-provenance.js';

describe('omitImageInheritedComposeLabels', () => {
  test('drops compose labels whose value matches the one baked into the image', () => {
    const labels = {
      'com.docker.compose.project': 'prod',
      'com.docker.compose.service': 'db',
      'dd.watch': 'true',
    };
    expect(
      omitImageInheritedComposeLabels(labels, {
        'com.docker.compose.project': 'prod',
        'com.docker.compose.service': 'db',
      }),
    ).toEqual({ 'dd.watch': 'true' });
  });

  test('keeps compose labels Compose set on the container', () => {
    const labels = {
      'com.docker.compose.project': 'prod',
      'com.docker.compose.service': 'db',
    };
    expect(omitImageInheritedComposeLabels(labels, {})).toBe(labels);
    expect(omitImageInheritedComposeLabels(labels, undefined)).toBe(labels);
  });

  test('keeps a compose label the deployment overrode with a different value', () => {
    const labels = {
      'com.docker.compose.project': 'real',
      'com.docker.compose.service': 'db',
    };
    expect(
      omitImageInheritedComposeLabels(labels, {
        'com.docker.compose.project': 'forged',
        'com.docker.compose.service': 'db',
      }),
    ).toEqual({ 'com.docker.compose.project': 'real' });
  });

  test('never touches labels outside the compose namespace', () => {
    const labels = { 'dd.tag.include': '^1\\.', 'org.opencontainers.image.source': 'x' };
    expect(omitImageInheritedComposeLabels(labels, { ...labels })).toBe(labels);
  });

  test('returns an empty object for missing container labels', () => {
    expect(omitImageInheritedComposeLabels(undefined, { a: 'b' })).toEqual({});
  });
});

describe('omitComposeLabelsMissingFrom', () => {
  test('drops compose labels the reference set does not carry', () => {
    expect(
      omitComposeLabelsMissingFrom(
        { 'com.docker.compose.project': 'prod', 'dd.watch': 'true' },
        { 'dd.watch': 'true' },
      ),
    ).toEqual({ 'dd.watch': 'true' });
  });

  test('keeps compose labels the reference set carries', () => {
    const labels = { 'com.docker.compose.project': 'prod' };
    expect(omitComposeLabelsMissingFrom(labels, { 'com.docker.compose.project': 'prod' })).toBe(
      labels,
    );
  });

  test('is a no-op without a reference set', () => {
    const labels = { 'com.docker.compose.project': 'prod' };
    expect(omitComposeLabelsMissingFrom(labels, undefined)).toBe(labels);
  });
});
