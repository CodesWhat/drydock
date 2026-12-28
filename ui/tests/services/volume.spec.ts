import {
  getVolumeDownloadUrl,
  listVolumeFiles,
  readUploadLimit,
  uploadVolumeFile,
  VolumeApiError,
} from '@/services/volume';

global.fetch = vi.fn();

function failure(status: number, statusText: string, body?: string | (() => Promise<string>)) {
  return {
    ok: false,
    status,
    statusText,
    text: typeof body === 'function' ? body : async () => body ?? '',
  } as unknown as Response;
}

describe('volume service', () => {
  beforeEach(() => {
    vi.mocked(fetch).mockReset();
  });

  describe('listVolumeFiles', () => {
    it('requests the listing with the path and watcher', async () => {
      const listing = { volume: 'data', path: '/a b', entries: [], truncated: false, inUse: false };
      vi.mocked(fetch).mockResolvedValueOnce({ ok: true, json: async () => listing } as Response);

      await expect(listVolumeFiles('my data', '/a b', 'local')).resolves.toEqual(listing);

      expect(fetch).toHaveBeenCalledWith(
        '/api/v1/volumes/my%20data/files?path=%2Fa+b&watcher=local',
        {
          credentials: 'include',
        },
      );
    });

    it('leaves the watcher out when there is none', async () => {
      vi.mocked(fetch).mockResolvedValueOnce({ ok: true, json: async () => ({}) } as Response);

      await listVolumeFiles('data', '/');

      expect(vi.mocked(fetch).mock.calls[0]?.[0]).toBe('/api/v1/volumes/data/files?path=%2F');
    });

    it('throws a VolumeApiError with the JSON message and reason', async () => {
      vi.mocked(fetch).mockResolvedValueOnce(
        failure(
          501,
          'Not Implemented',
          JSON.stringify({ error: 'No helper', details: { reason: 'not-containerized' } }),
        ),
      );

      const error = await listVolumeFiles('data', '/').catch((e) => e);

      expect(error).toBeInstanceOf(VolumeApiError);
      expect(error).toMatchObject({
        name: 'VolumeApiError',
        status: 501,
        message: 'No helper',
        reason: 'not-containerized',
      });
    });

    it('keeps the status text when the JSON error is blank or the reason is not a string', async () => {
      vi.mocked(fetch).mockResolvedValueOnce(
        failure(400, 'Bad Request', JSON.stringify({ error: '  ', details: { reason: 7 } })),
      );

      await expect(listVolumeFiles('data', '/')).rejects.toMatchObject({
        message: 'Bad Request',
        reason: undefined,
      });
    });

    it('reads a plain-text error body such as the rate limiter sends', async () => {
      vi.mocked(fetch).mockResolvedValueOnce(
        failure(429, 'Too Many Requests', ' Too many requests, slow down. '),
      );

      await expect(listVolumeFiles('data', '/')).rejects.toMatchObject({
        status: 429,
        message: 'Too many requests, slow down.',
        reason: undefined,
      });
    });

    it('falls back to the status text when the body is empty', async () => {
      vi.mocked(fetch).mockResolvedValueOnce(failure(502, 'Bad Gateway', '   '));

      await expect(listVolumeFiles('data', '/')).rejects.toMatchObject({ message: 'Bad Gateway' });
    });

    it('falls back to the status line when the body cannot be read and there is no status text', async () => {
      vi.mocked(fetch).mockResolvedValueOnce(
        failure(500, '', async () => {
          throw new Error('stream closed');
        }),
      );

      await expect(listVolumeFiles('data', '/')).rejects.toMatchObject({
        status: 500,
        message: 'HTTP 500',
      });
    });
  });

  describe('getVolumeDownloadUrl', () => {
    it('builds a raw file download link', () => {
      expect(getVolumeDownloadUrl('data', '/etc/app.conf', 'raw')).toBe(
        '/api/v1/volumes/data/download?path=%2Fetc%2Fapp.conf&format=raw',
      );
    });

    it('builds a tar directory download link with the watcher', () => {
      expect(getVolumeDownloadUrl('my data', '/etc', 'tar', 'edge.docker.main')).toBe(
        '/api/v1/volumes/my%20data/download?path=%2Fetc&format=tar&watcher=edge.docker.main',
      );
    });
  });

  describe('uploadVolumeFile', () => {
    const file = new File(['hello'], 'notes.txt');
    const result = {
      volume: 'data',
      watcher: 'local',
      path: '/notes.txt',
      size: 5,
      overwrite: false,
      replaced: false,
      inUse: false,
    };

    it('PUTs the file itself as an octet stream', async () => {
      vi.mocked(fetch).mockResolvedValueOnce({ ok: true, json: async () => result } as Response);

      await expect(uploadVolumeFile('data', '/notes.txt', file)).resolves.toEqual(result);

      expect(fetch).toHaveBeenCalledWith('/api/v1/volumes/data/files?path=%2Fnotes.txt', {
        method: 'PUT',
        credentials: 'include',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: file,
      });
    });

    it('sends the watcher and overwrite flag when set', async () => {
      vi.mocked(fetch).mockResolvedValueOnce({ ok: true, json: async () => result } as Response);

      await uploadVolumeFile('data', '/notes.txt', file, { watcher: 'local', overwrite: true });

      expect(vi.mocked(fetch).mock.calls[0]?.[0]).toBe(
        '/api/v1/volumes/data/files?path=%2Fnotes.txt&watcher=local&overwrite=true',
      );
    });

    it('does not send overwrite=false', async () => {
      vi.mocked(fetch).mockResolvedValueOnce({ ok: true, json: async () => result } as Response);

      await uploadVolumeFile('data', '/notes.txt', file, { overwrite: false });

      expect(vi.mocked(fetch).mock.calls[0]?.[0]).toBe(
        '/api/v1/volumes/data/files?path=%2Fnotes.txt',
      );
    });

    it('throws the exists reason on a 409', async () => {
      vi.mocked(fetch).mockResolvedValueOnce(
        failure(
          409,
          'Conflict',
          JSON.stringify({ error: 'exists', details: { reason: 'exists' } }),
        ),
      );

      await expect(uploadVolumeFile('data', '/notes.txt', file)).rejects.toMatchObject({
        status: 409,
        reason: 'exists',
      });
    });
  });

  describe('readUploadLimit', () => {
    it('reads the byte limit out of a 413 message', () => {
      const error = new VolumeApiError('File is larger than the 1048576 byte upload limit', 413);

      expect(readUploadLimit(error)).toBe(1048576);
    });

    it('returns undefined when the message names no limit', () => {
      expect(readUploadLimit(new VolumeApiError('Too large', 413))).toBeUndefined();
    });
  });
});
