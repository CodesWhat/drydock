import { flushPromises } from '@vue/test-utils';
import VolumeBrowserDialog from '@/components/containers/VolumeBrowserDialog.vue';
import { VolumeApiError } from '@/services/volume';
import { mountWithPlugins } from '../../helpers/mount';

const mocks = vi.hoisted(() => ({
  listVolumeFiles: vi.fn(),
  uploadVolumeFile: vi.fn(),
}));

vi.mock('@/services/volume', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/volume')>()),
  listVolumeFiles: mocks.listVolumeFiles,
  uploadVolumeFile: mocks.uploadVolumeFile,
}));

type Entry = {
  name: string;
  type: 'file' | 'dir' | 'symlink' | 'other';
  size: number;
  mtime: string | null;
  mode: number;
  target?: string | null;
};

const MTIME = '2026-01-02T03:04:05.000Z';

function entry(overrides: Partial<Entry> & Pick<Entry, 'name'>): Entry {
  return { type: 'file', size: 2048, mtime: MTIME, mode: 0o644, ...overrides };
}

function listing(path: string, entries: Entry[], extra: Record<string, unknown> = {}) {
  return {
    volume: 'data',
    watcher: 'local',
    path,
    entries,
    truncated: false,
    inUse: false,
    ...extra,
  };
}

const ROOT_ENTRIES = [
  entry({ name: 'logs', type: 'dir', size: 0 }),
  entry({ name: 'app.conf' }),
  entry({ name: 'current', type: 'symlink', size: 0, target: '/data/v2' }),
  entry({ name: 'broken', type: 'other', size: 0, mtime: null, mode: 0 }),
  entry({ name: 'fifo', type: 'other', size: 0 }),
];

const mounted: Array<{ unmount: () => void }> = [];

function open(props: { volume?: string; watcher?: string } = {}) {
  const wrapper = mountWithPlugins(VolumeBrowserDialog, {
    props: { volume: 'data', ...props },
    attachTo: document.body,
  });
  mounted.push(wrapper);
  return wrapper;
}

function q<T extends HTMLElement = HTMLElement>(test: string): T | null {
  return document.body.querySelector<T>(`[data-test="${test}"]`);
}

function qa(test: string): HTMLElement[] {
  return [...document.body.querySelectorAll<HTMLElement>(`[data-test="${test}"]`)];
}

function need<T extends HTMLElement = HTMLElement>(test: string): T {
  const element = q<T>(test);
  if (!element) {
    throw new Error(`missing [data-test="${test}"]`);
  }
  return element;
}

function entryRows(): HTMLElement[] {
  return [
    ...document.body.querySelectorAll<HTMLElement>(
      '[data-test="volume-entries"] .dd-data-table-row',
    ),
  ];
}

async function click(test: string) {
  need(test).click();
  await flushPromises();
}

async function choose(file: File) {
  const input = need<HTMLInputElement>('volume-upload-input');
  Object.defineProperty(input, 'files', { value: [file], configurable: true });
  input.dispatchEvent(new Event('change', { bubbles: true }));
  await flushPromises();
}

async function opened(props: { volume?: string; watcher?: string } = {}) {
  mocks.listVolumeFiles.mockResolvedValueOnce(listing('/', ROOT_ENTRIES));
  const wrapper = open(props);
  await flushPromises();
  return wrapper;
}

describe('VolumeBrowserDialog', () => {
  beforeEach(() => {
    mocks.listVolumeFiles.mockReset();
    mocks.uploadVolumeFile.mockReset();
  });

  afterEach(() => {
    for (const wrapper of mounted.splice(0)) {
      wrapper.unmount();
    }
  });

  it('shows a loading state until the root listing arrives', async () => {
    let resolve: (value: unknown) => void = () => {};
    mocks.listVolumeFiles.mockReturnValueOnce(new Promise((r) => (resolve = r)));

    open({ watcher: 'local' });
    await flushPromises();

    expect(need('volume-loading')).toBeTruthy();
    expect(need<HTMLButtonElement>('volume-upload-button').disabled).toBe(true);
    expect(mocks.listVolumeFiles).toHaveBeenCalledWith('data', '/', 'local');

    resolve(listing('/', []));
    await flushPromises();

    expect(q('volume-loading')).toBeNull();
    expect(need('volume-empty')).toBeTruthy();
    expect(q('volume-entries')).toBeNull();
    expect(need<HTMLButtonElement>('volume-upload-button').disabled).toBe(false);
  });

  it('lists entries with name, type, size and modified time', async () => {
    await opened();

    const rows = entryRows();
    expect(rows).toHaveLength(5);
    expect(need('volume-browser').textContent).toContain('Volume data');
    expect(rows[1]?.textContent).toContain('app.conf');
    expect(rows[1]?.textContent).toContain('File');
    expect(rows[1]?.textContent).toContain('2.0 KB');
    expect(rows[1]?.textContent).toContain(new Date(MTIME).toLocaleString());
    expect(rows[0]?.textContent).toContain('Folder');
    expect(rows[0]?.textContent).toContain('—');
    expect(q('volume-truncated')).toBeNull();
  });

  it('opens a folder, shows the breadcrumb and walks back up through it', async () => {
    await opened();
    mocks.listVolumeFiles.mockResolvedValueOnce(
      listing('/logs', [entry({ name: 'old', type: 'dir', size: 0 })]),
    );

    await click('volume-open-dir');

    expect(mocks.listVolumeFiles).toHaveBeenLastCalledWith('data', '/logs', undefined);
    expect(qa('volume-breadcrumb-segment').map((el) => el.textContent?.trim())).toEqual(['logs']);

    mocks.listVolumeFiles.mockResolvedValueOnce(listing('/logs/old', []));
    await click('volume-open-dir');

    expect(mocks.listVolumeFiles).toHaveBeenLastCalledWith('data', '/logs/old', undefined);
    expect(qa('volume-breadcrumb-segment').map((el) => el.textContent?.trim())).toEqual([
      'logs',
      'old',
    ]);

    mocks.listVolumeFiles.mockResolvedValueOnce(listing('/logs', []));
    await click('volume-breadcrumb-segment');

    expect(mocks.listVolumeFiles).toHaveBeenLastCalledWith('data', '/logs', undefined);

    mocks.listVolumeFiles.mockResolvedValueOnce(listing('/', ROOT_ENTRIES));
    await click('volume-breadcrumb-root');

    expect(mocks.listVolumeFiles).toHaveBeenLastCalledWith('data', '/', undefined);
    expect(qa('volume-breadcrumb-segment')).toHaveLength(0);
  });

  it('shows symlinks with their target in a tooltip and does not open them', async () => {
    await opened();

    const symlink = need('volume-symlink');
    expect(symlink.tagName).toBe('SPAN');
    expect(symlink.getAttribute('title')).toContain('/data/v2');
    expect(symlink.textContent).toContain('current');
    expect(qa('volume-open-dir')).toHaveLength(1);

    symlink.click();
    await flushPromises();

    expect(mocks.listVolumeFiles).toHaveBeenCalledTimes(1);
  });

  it('falls back to a question mark when a symlink has no target', async () => {
    mocks.listVolumeFiles.mockResolvedValueOnce(
      listing('/', [entry({ name: 'dangling', type: 'symlink', size: 0 })]),
    );
    open();
    await flushPromises();

    expect(need('volume-symlink').getAttribute('title')).toContain('?');
  });

  it('flags entries the helper could not read', async () => {
    await opened();

    expect(qa('volume-unreadable')).toHaveLength(1);
    expect(need('volume-unreadable').textContent).toContain("Can't read this entry");
  });

  it('offers raw downloads for files and tar downloads for folders, but none for special entries', async () => {
    await opened({ watcher: 'edge.docker.main' });

    const links = qa('volume-download');
    expect(links).toHaveLength(2);
    expect(links[0]?.getAttribute('href')).toBe(
      '/api/v1/volumes/data/download?path=%2Flogs&format=tar&watcher=edge.docker.main',
    );
    expect(links[0]?.getAttribute('aria-label')).toBe('Download logs as a tar archive');
    expect(links[1]?.getAttribute('href')).toBe(
      '/api/v1/volumes/data/download?path=%2Fapp.conf&format=raw&watcher=edge.docker.main',
    );
    expect(links[1]?.getAttribute('aria-label')).toBe('Download app.conf');
  });

  it('builds download paths relative to the open folder', async () => {
    await opened();
    mocks.listVolumeFiles.mockResolvedValueOnce(listing('/logs', [entry({ name: 'a.log' })]));
    await click('volume-open-dir');

    expect(need('volume-download').getAttribute('href')).toBe(
      '/api/v1/volumes/data/download?path=%2Flogs%2Fa.log&format=raw',
    );
  });

  it('shows a notice when the listing was truncated', async () => {
    mocks.listVolumeFiles.mockResolvedValueOnce(
      listing('/', [entry({ name: 'a' }), entry({ name: 'b' })], { truncated: true }),
    );
    open();
    await flushPromises();

    expect(need('volume-truncated').textContent).toContain('first 2 entries');
  });

  it('warns while a running container uses the volume', async () => {
    mocks.listVolumeFiles.mockResolvedValueOnce(listing('/', [], { inUse: true }));
    open();
    await flushPromises();

    expect(need('volume-in-use').textContent).toContain('running container');
  });

  it('does not warn when in use is false or unknown', async () => {
    mocks.listVolumeFiles.mockResolvedValueOnce(listing('/', [], { inUse: null }));
    open();
    await flushPromises();

    expect(q('volume-in-use')).toBeNull();
  });

  describe('listing errors', () => {
    async function failWith(error: unknown) {
      mocks.listVolumeFiles.mockRejectedValueOnce(error);
      open();
      await flushPromises();
      return need('volume-load-error').textContent ?? '';
    }

    it('explains a 501 from a host managed by an agent', async () => {
      expect(await failWith(new VolumeApiError('x', 501, 'agent-watcher-unsupported'))).toContain(
        "isn't available for hosts managed by an agent",
      );
      expect(q('volume-loading')).toBeNull();
    });

    it('explains a 501 when Drydock is not containerized', async () => {
      expect(await failWith(new VolumeApiError('x', 501, 'not-containerized'))).toContain(
        'has to run in a container',
      );
    });

    it('explains a 501 while the watcher is not ready', async () => {
      expect(await failWith(new VolumeApiError('x', 501, 'watcher-not-ready'))).toContain(
        "isn't ready yet",
      );
    });

    it('names a permission-denied 403 separately from a role 403', async () => {
      expect(await failWith(new VolumeApiError('x', 403, 'permission-denied'))).toContain(
        "isn't allowed to read or write this path",
      );
    });

    it('explains a role 403', async () => {
      expect(await failWith(new VolumeApiError('Forbidden', 403))).toContain(
        'needs the admin role',
      );
    });

    it('explains the rate limit', async () => {
      expect(await failWith(new VolumeApiError('Too many', 429))).toContain(
        'Too many volume requests',
      );
    });

    it('explains a missing volume', async () => {
      expect(await failWith(new VolumeApiError('x', 404, 'volume-not-found'))).toContain(
        'no longer exists on the host',
      );
    });

    it('explains a missing folder', async () => {
      expect(await failWith(new VolumeApiError('x', 404, 'path-not-found'))).toContain(
        'That folder no longer exists',
      );
    });

    it('shows the server message for anything else', async () => {
      expect(await failWith(new VolumeApiError('helper exploded', 500))).toContain(
        "Couldn't browse the volume: helper exploded",
      );
    });

    it('shows the message of a plain error', async () => {
      expect(await failWith(new Error('offline'))).toContain('offline');
    });

    it('retries the failed folder', async () => {
      await failWith(new VolumeApiError('x', 500));
      mocks.listVolumeFiles.mockResolvedValueOnce(listing('/', [entry({ name: 'ok' })]));

      await click('volume-retry');

      expect(q('volume-load-error')).toBeNull();
      expect(entryRows()).toHaveLength(1);
    });

    it('keeps the current folder open when another folder cannot be opened', async () => {
      await opened();
      mocks.listVolumeFiles.mockRejectedValueOnce(
        new VolumeApiError('x', 403, 'permission-denied'),
      );

      await click('volume-open-dir');

      expect(need('volume-load-error').textContent).toContain("isn't allowed");
      expect(entryRows()).toHaveLength(5);
      expect(qa('volume-breadcrumb-segment')).toHaveLength(0);

      mocks.listVolumeFiles.mockResolvedValueOnce(listing('/logs', []));
      await click('volume-retry');

      expect(mocks.listVolumeFiles).toHaveBeenLastCalledWith('data', '/logs', undefined);
    });
  });

  it('ignores a listing that a newer request has replaced', async () => {
    await opened();
    let resolveSlow: (value: unknown) => void = () => {};
    mocks.listVolumeFiles.mockReturnValueOnce(new Promise((r) => (resolveSlow = r)));
    mocks.listVolumeFiles.mockResolvedValueOnce(listing('/logs', [entry({ name: 'fresh' })]));

    // Folder buttons stay live while a listing loads, so a second click can overtake the first.
    need('volume-open-dir').click();
    await flushPromises();
    need('volume-open-dir').click();
    await flushPromises();

    resolveSlow(listing('/stale', [entry({ name: 'stale' })]));
    await flushPromises();

    expect(entryRows()).toHaveLength(1);
    expect(need('volume-entries').textContent).toContain('fresh');
    expect(qa('volume-breadcrumb-segment').map((el) => el.textContent?.trim())).toEqual(['logs']);
  });

  it('ignores a failure that a newer request has replaced', async () => {
    await opened();
    let rejectSlow: (reason: unknown) => void = () => {};
    mocks.listVolumeFiles.mockReturnValueOnce(new Promise((_, reject) => (rejectSlow = reject)));
    mocks.listVolumeFiles.mockResolvedValueOnce(listing('/logs', [entry({ name: 'fresh' })]));

    need('volume-open-dir').click();
    await flushPromises();
    need('volume-open-dir').click();
    await flushPromises();

    rejectSlow(new VolumeApiError('late', 500));
    await flushPromises();

    expect(q('volume-load-error')).toBeNull();
    expect(need('volume-entries').textContent).toContain('fresh');
  });

  describe('upload', () => {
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

    it('opens the file picker from the upload button', async () => {
      await opened();
      const click = vi.spyOn(need<HTMLInputElement>('volume-upload-input'), 'click');

      need('volume-upload-button').click();

      expect(click).toHaveBeenCalled();
    });

    it('uploads into the open folder, reports it and reloads the listing', async () => {
      await opened({ watcher: 'local' });
      mocks.listVolumeFiles.mockResolvedValueOnce(listing('/logs', []));
      await click('volume-open-dir');
      mocks.uploadVolumeFile.mockResolvedValueOnce({ ...result, inUse: true });
      mocks.listVolumeFiles.mockResolvedValueOnce(
        listing('/logs', [entry({ name: 'notes.txt' })], { inUse: true }),
      );

      await choose(file);

      expect(mocks.uploadVolumeFile).toHaveBeenCalledWith('data', '/logs/notes.txt', file, {
        watcher: 'local',
        overwrite: false,
      });
      expect(need('volume-upload-notice').textContent).toContain('Uploaded notes.txt');
      expect(need('volume-in-use')).toBeTruthy();
      expect(need('volume-entries').textContent).toContain('notes.txt');
      expect(q('volume-uploading')).toBeNull();
    });

    it('uploads into the root folder without a doubled slash', async () => {
      await opened();
      mocks.uploadVolumeFile.mockResolvedValueOnce(result);
      mocks.listVolumeFiles.mockResolvedValueOnce(listing('/', []));

      await choose(file);

      expect(mocks.uploadVolumeFile.mock.calls[0]?.[1]).toBe('/notes.txt');
    });

    it('shows an upload in progress and locks the button meanwhile', async () => {
      await opened();
      let resolve: (value: unknown) => void = () => {};
      mocks.uploadVolumeFile.mockReturnValueOnce(new Promise((r) => (resolve = r)));
      mocks.listVolumeFiles.mockResolvedValueOnce(listing('/', []));

      await choose(file);

      expect(need('volume-uploading')).toBeTruthy();
      expect(need<HTMLButtonElement>('volume-upload-button').disabled).toBe(true);

      resolve(result);
      await flushPromises();

      expect(q('volume-uploading')).toBeNull();
    });

    it('ignores a change event with no file', async () => {
      await opened();
      const input = need<HTMLInputElement>('volume-upload-input');
      Object.defineProperty(input, 'files', { value: [], configurable: true });

      input.dispatchEvent(new Event('change', { bubbles: true }));
      await flushPromises();

      expect(mocks.uploadVolumeFile).not.toHaveBeenCalled();
    });

    it('asks before overwriting and resends with overwrite on accept', async () => {
      await opened();
      mocks.uploadVolumeFile.mockRejectedValueOnce(new VolumeApiError('exists', 409, 'exists'));

      await choose(file);

      expect(need('volume-overwrite-confirm').textContent).toContain('notes.txt already exists');
      expect(q('volume-upload-error')).toBeNull();

      mocks.uploadVolumeFile.mockResolvedValueOnce({ ...result, overwrite: true, replaced: true });
      mocks.listVolumeFiles.mockResolvedValueOnce(listing('/', []));
      await click('volume-overwrite-accept');

      expect(mocks.uploadVolumeFile).toHaveBeenLastCalledWith('data', '/notes.txt', file, {
        watcher: undefined,
        overwrite: true,
      });
      expect(q('volume-overwrite-confirm')).toBeNull();
      expect(need('volume-upload-notice').textContent).toContain('Uploaded notes.txt');
    });

    it('drops the upload when the overwrite is cancelled', async () => {
      await opened();
      mocks.uploadVolumeFile.mockRejectedValueOnce(new VolumeApiError('exists', 409, 'exists'));
      await choose(file);

      await click('volume-overwrite-cancel');

      expect(q('volume-overwrite-confirm')).toBeNull();
      expect(mocks.uploadVolumeFile).toHaveBeenCalledTimes(1);
    });

    it('reports a failed overwrite instead of asking again', async () => {
      await opened();
      mocks.uploadVolumeFile.mockRejectedValueOnce(new VolumeApiError('exists', 409, 'exists'));
      await choose(file);
      mocks.uploadVolumeFile.mockRejectedValueOnce(new VolumeApiError('boom', 500));

      await click('volume-overwrite-accept');

      expect(q('volume-overwrite-confirm')).toBeNull();
      expect(need('volume-upload-error').textContent).toContain('Upload failed: boom');
    });

    it('sends the overwrite only once when accept is clicked twice', async () => {
      await opened();
      mocks.uploadVolumeFile.mockRejectedValueOnce(new VolumeApiError('exists', 409, 'exists'));
      await choose(file);
      mocks.uploadVolumeFile.mockResolvedValueOnce(result);
      mocks.listVolumeFiles.mockResolvedValueOnce(listing('/', []));
      const accept = need('volume-overwrite-accept');

      accept.click();
      accept.click();
      await flushPromises();

      expect(mocks.uploadVolumeFile).toHaveBeenCalledTimes(2);
    });

    it('does not treat a 409 with another reason as an overwrite prompt', async () => {
      await opened();
      mocks.uploadVolumeFile.mockRejectedValueOnce(new VolumeApiError('busy', 409, 'other'));

      await choose(file);

      expect(q('volume-overwrite-confirm')).toBeNull();
      expect(need('volume-upload-error').textContent).toContain('Upload failed: busy');
    });

    it('shows the limit from a 413', async () => {
      await opened();
      mocks.uploadVolumeFile.mockRejectedValueOnce(
        new VolumeApiError('File is larger than the 1048576 byte upload limit', 413),
      );

      await choose(file);

      expect(need('volume-upload-error').textContent).toContain('upload limit of 1.0 MB');
    });

    it('handles a 413 that names no limit', async () => {
      await opened();
      mocks.uploadVolumeFile.mockRejectedValueOnce(new VolumeApiError('Too large', 413));

      await choose(file);

      expect(need('volume-upload-error').textContent).toContain('larger than the upload limit.');
    });

    it('explains a 501 on upload', async () => {
      await opened();
      mocks.uploadVolumeFile.mockRejectedValueOnce(
        new VolumeApiError('x', 501, 'agent-watcher-unsupported'),
      );

      await choose(file);

      expect(need('volume-upload-error').textContent).toContain('managed by an agent');
    });

    it('explains a 403 and a rate limit on upload', async () => {
      await opened();
      mocks.uploadVolumeFile.mockRejectedValueOnce(new VolumeApiError('x', 403));
      await choose(file);
      expect(need('volume-upload-error').textContent).toContain('admin role');

      mocks.uploadVolumeFile.mockRejectedValueOnce(new VolumeApiError('x', 429));
      await choose(file);
      expect(need('volume-upload-error').textContent).toContain('Too many volume requests');
    });
  });

  describe('closing', () => {
    it('closes from the close button', async () => {
      const wrapper = await opened();

      await click('volume-browser-close');

      expect(wrapper.emitted('close')).toHaveLength(1);
    });

    it('closes on Escape', async () => {
      const wrapper = await opened();

      need('volume-browser').dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
      await flushPromises();

      expect(wrapper.emitted('close')).toHaveLength(1);
    });

    it('closes on a click on the backdrop but not inside the dialog', async () => {
      const wrapper = await opened();

      need('volume-breadcrumb').dispatchEvent(new Event('pointerdown', { bubbles: true }));
      expect(wrapper.emitted('close')).toBeUndefined();

      need('volume-browser').dispatchEvent(new Event('pointerdown', { bubbles: true }));
      expect(wrapper.emitted('close')).toHaveLength(1);
    });
  });
});
