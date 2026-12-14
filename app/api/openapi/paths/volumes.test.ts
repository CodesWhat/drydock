import { describe, expect, test } from 'vitest';
import { volumePaths } from './volumes.js';

describe('volumePaths', () => {
  test('documents the list and download operations', () => {
    expect(Object.keys(volumePaths)).toStrictEqual([
      '/api/v1/volumes/{name}/files',
      '/api/v1/volumes/{name}/download',
    ]);
    const list = volumePaths['/api/v1/volumes/{name}/files'].get;
    expect(list.operationId).toBe('listVolumeFiles');
    expect(Object.keys(list.responses)).toStrictEqual([
      '200',
      '400',
      '401',
      '403',
      '404',
      '429',
      '501',
      '502',
      '504',
    ]);
    expect(list.responses[200].content['application/json'].schema.required).toContain('inUse');

    const download = volumePaths['/api/v1/volumes/{name}/download'].get;
    expect(download.operationId).toBe('downloadVolumePath');
    expect(Object.keys(download.responses[200].content)).toStrictEqual([
      'application/x-tar',
      'application/octet-stream',
    ]);
    expect(download.parameters.map((parameter) => parameter.name)).toStrictEqual([
      'name',
      'path',
      'watcher',
      'format',
    ]);
    expect(Object.keys(download.responses)).toContain('413');
  });
});
