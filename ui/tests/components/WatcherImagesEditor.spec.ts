import { flushPromises } from '@vue/test-utils';
import WatcherImagesEditor from '@/components/WatcherImagesEditor.vue';
import { setCurrentAuthority } from '@/composables/useCan';
import {
  getWatcherImages,
  saveWatcherImages,
  type WatcherImageEntry,
  WatcherImagesHttpError,
  type WatcherImagesOutcome,
  type WatcherImagesSnapshot,
} from '@/services/watcher-images';
import { mountWithPlugins } from '../helpers/mount';

vi.mock('@/services/watcher-images', async (original) => ({
  ...(await original<typeof import('@/services/watcher-images')>()),
  getWatcherImages: vi.fn(),
  saveWatcherImages: vi.fn(),
}));

const revision = 'a'.repeat(43);
const nextRevision = 'b'.repeat(43);

const web: WatcherImageEntry = {
  name: 'web',
  image: 'nginx:1.27',
  labels: { 'dd.watch': 'true' },
  raw: { image: 'nginx:1.27', name: 'web', labels: { 'dd.watch': 'true' } },
};
const db: WatcherImageEntry = {
  name: 'postgres',
  image: 'postgres:16',
  labels: {},
  raw: 'postgres:16',
};
const tagged: WatcherImageEntry = {
  name: 'cache',
  image: 'redis:7',
  labels: { 'dd.tag.include': '^7' },
  raw: { image: 'redis:7', tag: { include: '^7' } },
};

function snapshot(overrides: Partial<WatcherImagesSnapshot> = {}): WatcherImagesSnapshot {
  return {
    watcher: 'files',
    path: '/config/images.yml',
    available: true,
    revision,
    writable: true,
    entries: [web, db],
    ...overrides,
  };
}

function outcome(overrides: Partial<WatcherImagesOutcome> = {}): WatcherImagesOutcome {
  return {
    status: 200,
    saved: true,
    applied: true,
    revision: nextRevision,
    added: [],
    changed: [],
    removed: [],
    entries: [web, db],
    errors: [],
    ...overrides,
  };
}

async function openEditor(snap: WatcherImagesSnapshot = snapshot()) {
  vi.mocked(getWatcherImages).mockResolvedValue(snap);
  const wrapper = mountWithPlugins(WatcherImagesEditor, { props: { name: 'files' } });
  await wrapper.get('[data-testid="open-images"]').trigger('click');
  await flushPromises();
  return wrapper;
}

describe('file watcher image list editor', () => {
  beforeEach(() => {
    setCurrentAuthority(undefined);
    vi.mocked(getWatcherImages).mockReset();
    vi.mocked(saveWatcherImages).mockReset();
  });
  afterEach(() => setCurrentAuthority(undefined));

  describe('list', () => {
    it('loads nothing until Manage images is clicked, then lists name, image and labels', async () => {
      const wrapper = mountWithPlugins(WatcherImagesEditor, { props: { name: 'files' } });
      expect(getWatcherImages).not.toHaveBeenCalled();
      expect(wrapper.find('[data-testid="images-entry"]').exists()).toBe(false);
      vi.mocked(getWatcherImages).mockResolvedValue(snapshot());
      await wrapper.get('[data-testid="open-images"]').trigger('click');
      await flushPromises();
      expect(getWatcherImages).toHaveBeenCalledWith('files');
      const entries = wrapper.findAll('[data-testid="images-entry"]');
      expect(entries).toHaveLength(2);
      expect(entries[0].get('[data-testid="images-entry-name"]').text()).toBe('web');
      expect(entries[0].get('[data-testid="images-entry-image"]').text()).toBe('nginx:1.27');
      expect(entries[0].get('[data-testid="images-entry-labels"]').text()).toBe('dd.watch=true');
      expect(entries[1].find('[data-testid="images-entry-labels"]').exists()).toBe(false);
      expect(wrapper.get('[data-testid="images-path"]').text()).toContain('/config/images.yml');
      expect(wrapper.find('[data-testid="images-read-only"]').exists()).toBe(false);
      expect(wrapper.find('[data-testid="open-images"]').exists()).toBe(false);
    });

    it('shows a loading status, and no list, until the snapshot arrives', async () => {
      let resolve: (value: WatcherImagesSnapshot) => void = () => {};
      vi.mocked(getWatcherImages).mockReturnValue(new Promise((done) => (resolve = done)));
      const wrapper = mountWithPlugins(WatcherImagesEditor, { props: { name: 'files' } });
      await wrapper.get('[data-testid="open-images"]').trigger('click');
      expect(wrapper.get('[role="status"]').text()).toContain('Loading');
      expect(wrapper.find('[data-testid="images-entry"]').exists()).toBe(false);
      resolve(snapshot());
      await flushPromises();
      expect(wrapper.find('[role="status"]').exists()).toBe(false);
      expect(wrapper.findAll('[data-testid="images-entry"]')).toHaveLength(2);
    });

    it('says so when the list is empty', async () => {
      const wrapper = await openEditor(snapshot({ entries: [] }));
      expect(wrapper.get('[data-testid="images-empty"]').text()).toContain('no images');
    });

    it('closes the panel and offers Manage images again', async () => {
      const wrapper = await openEditor();
      await wrapper.get('[data-testid="close-images"]').trigger('click');
      expect(wrapper.find('[data-testid="images-entry"]').exists()).toBe(false);
      expect(wrapper.find('[data-testid="open-images"]').exists()).toBe(true);
    });

    it('closes when the watcher changes', async () => {
      const wrapper = await openEditor();
      await wrapper.setProps({ name: 'other' });
      expect(wrapper.find('[data-testid="open-images"]').exists()).toBe(true);
    });

    it.each([
      [403, 'recovery-assurance', 'recovery code'],
      [403, undefined, 'not authorized'],
      [401, undefined, 'not authorized'],
      [404, undefined, 'No file watcher has this name'],
      [501, undefined, 'does not provide'],
      [429, undefined, 'Too many'],
      [500, undefined, 'Could not load'],
    ])('explains a failed load with HTTP %s %s', async (status, reason, text) => {
      vi.mocked(getWatcherImages).mockRejectedValue(new WatcherImagesHttpError(status, reason));
      const wrapper = mountWithPlugins(WatcherImagesEditor, { props: { name: 'files' } });
      await wrapper.get('[data-testid="open-images"]').trigger('click');
      await flushPromises();
      expect(wrapper.get('[role="alert"]').text()).toContain(text);
      expect(wrapper.find('[data-testid="images-entry"]').exists()).toBe(false);
      expect(wrapper.find('[data-testid="add-image"]').exists()).toBe(false);
      vi.mocked(getWatcherImages).mockResolvedValue(snapshot());
      await wrapper.get('[data-testid="reload-images"]').trigger('click');
      await flushPromises();
      expect(wrapper.findAll('[data-testid="images-entry"]')).toHaveLength(2);
      expect(wrapper.find('[role="alert"]').exists()).toBe(false);
    });

    it('treats a failure that is not an HTTP error as a load failure', async () => {
      vi.mocked(getWatcherImages).mockRejectedValue(new Error('offline'));
      const wrapper = mountWithPlugins(WatcherImagesEditor, { props: { name: 'files' } });
      await wrapper.get('[data-testid="open-images"]').trigger('click');
      await flushPromises();
      expect(wrapper.get('[role="alert"]').text()).toContain('Could not load');
    });

    it('ignores a load that finishes after the panel was closed', async () => {
      let resolve: (value: WatcherImagesSnapshot) => void = () => {};
      vi.mocked(getWatcherImages).mockReturnValue(new Promise((done) => (resolve = done)));
      const wrapper = mountWithPlugins(WatcherImagesEditor, { props: { name: 'files' } });
      await wrapper.get('[data-testid="open-images"]').trigger('click');
      await wrapper.get('[data-testid="close-images"]').trigger('click');
      resolve(snapshot());
      await flushPromises();
      expect(wrapper.find('[data-testid="images-entry"]').exists()).toBe(false);
      expect(wrapper.find('[data-testid="open-images"]').exists()).toBe(true);
    });

    it('ignores a failed load that finishes after the panel was closed', async () => {
      let reject: (error: unknown) => void = () => {};
      vi.mocked(getWatcherImages).mockReturnValue(new Promise((_, fail) => (reject = fail)));
      const wrapper = mountWithPlugins(WatcherImagesEditor, { props: { name: 'files' } });
      await wrapper.get('[data-testid="open-images"]').trigger('click');
      await wrapper.get('[data-testid="close-images"]').trigger('click');
      reject(new Error('late'));
      await flushPromises();
      expect(wrapper.find('[role="alert"]').exists()).toBe(false);
    });
  });

  describe('add', () => {
    it('sends a bare image string with the loaded revision', async () => {
      const wrapper = await openEditor();
      await wrapper.get('[data-testid="add-image"]').trigger('click');
      expect(wrapper.find('[data-testid="add-image"]').exists()).toBe(false);
      await wrapper.get('[data-field="image"]').setValue('  alpine:3.20  ');
      vi.mocked(saveWatcherImages).mockResolvedValue(
        outcome({
          added: ['alpine:3.20'],
          entries: [
            web,
            db,
            { name: 'alpine', image: 'alpine:3.20', labels: {}, raw: 'alpine:3.20' },
          ],
        }),
      );
      await wrapper.get('[data-testid="images-form"]').trigger('submit');
      await flushPromises();
      expect(saveWatcherImages).toHaveBeenCalledWith('files', {
        revision,
        changes: [{ operation: 'add', entry: 'alpine:3.20' }],
      });
      expect(wrapper.findAll('[data-testid="images-entry"]')).toHaveLength(3);
      expect(wrapper.find('[data-testid="images-form"]').exists()).toBe(false);
      expect(wrapper.get('[data-testid="images-result"]').text()).toContain('Saved');
      expect(wrapper.get('[data-testid="images-result"]').attributes('role')).toBe('status');
    });

    it('sends a map with name and labels, and uses the new revision for the next save', async () => {
      const wrapper = await openEditor();
      await wrapper.get('[data-testid="add-image"]').trigger('click');
      await wrapper.get('[data-field="image"]').setValue('alpine:3.20');
      await wrapper.get('[data-field="name"]').setValue(' base ');
      await wrapper
        .get('[data-field="labels"]')
        .setValue('dd.watch=true\n\n dd.tag.include = ^3 \ndd.x=a=b');
      vi.mocked(saveWatcherImages).mockResolvedValue(outcome());
      await wrapper.get('[data-testid="images-form"]').trigger('submit');
      await flushPromises();
      expect(saveWatcherImages).toHaveBeenLastCalledWith('files', {
        revision,
        changes: [
          {
            operation: 'add',
            entry: {
              image: 'alpine:3.20',
              name: 'base',
              labels: { 'dd.watch': 'true', 'dd.tag.include': '^3', 'dd.x': 'a=b' },
            },
          },
        ],
      });
      await wrapper.get('[data-testid="add-image"]').trigger('click');
      await wrapper.get('[data-field="image"]').setValue('busybox');
      await wrapper.get('[data-testid="images-form"]').trigger('submit');
      await flushPromises();
      expect(saveWatcherImages).toHaveBeenLastCalledWith('files', {
        revision: nextRevision,
        changes: [{ operation: 'add', entry: 'busybox' }],
      });
    });

    it.each([
      ['', '', 'Enter an image reference'],
      ['nginx 1', '', 'cannot contain spaces'],
      ['nginx:1', 'no equals sign', 'key=value'],
      ['nginx:1', '=value', 'key=value'],
    ])('rejects image %j and labels %j before sending anything', async (image, labels, text) => {
      const wrapper = await openEditor();
      await wrapper.get('[data-testid="add-image"]').trigger('click');
      await wrapper.get('[data-field="image"]').setValue(image);
      await wrapper.get('[data-field="labels"]').setValue(labels);
      await wrapper.get('[data-testid="images-form"]').trigger('submit');
      await flushPromises();
      expect(wrapper.get('[data-testid="images-form-error"]').text()).toContain(text);
      expect(saveWatcherImages).not.toHaveBeenCalled();
    });

    it('cancels the form without sending anything', async () => {
      const wrapper = await openEditor();
      await wrapper.get('[data-testid="add-image"]').trigger('click');
      await wrapper.get('[data-field="image"]').setValue('alpine');
      await wrapper.get('[data-testid="cancel-image"]').trigger('click');
      expect(wrapper.find('[data-testid="images-form"]').exists()).toBe(false);
      expect(saveWatcherImages).not.toHaveBeenCalled();
    });
  });

  describe('edit', () => {
    it('fills the form from the entry as written and sends set with the entry name', async () => {
      const wrapper = await openEditor();
      await wrapper.get('[data-testid="edit-image-web"]').trigger('click');
      expect((wrapper.get('[data-field="image"]').element as HTMLInputElement).value).toBe(
        'nginx:1.27',
      );
      expect((wrapper.get('[data-field="name"]').element as HTMLInputElement).value).toBe('web');
      expect((wrapper.get('[data-field="labels"]').element as HTMLTextAreaElement).value).toBe(
        'dd.watch=true',
      );
      await wrapper.get('[data-field="image"]').setValue('nginx:1.28');
      vi.mocked(saveWatcherImages).mockResolvedValue(
        outcome({ changed: [{ from: 'nginx:1.27', to: 'nginx:1.28' }] }),
      );
      await wrapper.get('[data-testid="images-form"]').trigger('submit');
      await flushPromises();
      expect(saveWatcherImages).toHaveBeenCalledWith('files', {
        revision,
        changes: [
          {
            operation: 'set',
            name: 'web',
            entry: { image: 'nginx:1.28', name: 'web', labels: { 'dd.watch': 'true' } },
          },
        ],
      });
      expect(wrapper.find('[data-testid="images-form"]').exists()).toBe(false);
    });

    it('edits a bare string entry and writes a bare string back', async () => {
      const wrapper = await openEditor();
      await wrapper.get('[data-testid="edit-image-postgres"]').trigger('click');
      expect((wrapper.get('[data-field="image"]').element as HTMLInputElement).value).toBe(
        'postgres:16',
      );
      await wrapper.get('[data-field="image"]').setValue('postgres:17');
      vi.mocked(saveWatcherImages).mockResolvedValue(outcome());
      await wrapper.get('[data-testid="images-form"]').trigger('submit');
      await flushPromises();
      expect(saveWatcherImages).toHaveBeenCalledWith('files', {
        revision,
        changes: [{ operation: 'set', name: 'postgres', entry: 'postgres:17' }],
      });
    });

    it('keeps a tag block the form has no field for, and untouched label values as written', async () => {
      const wrapper = await openEditor(snapshot({ entries: [tagged] }));
      await wrapper.get('[data-testid="edit-image-cache"]').trigger('click');
      await wrapper.get('[data-field="name"]').setValue('cache2');
      vi.mocked(saveWatcherImages).mockResolvedValue(outcome());
      await wrapper.get('[data-testid="images-form"]').trigger('submit');
      await flushPromises();
      expect(saveWatcherImages).toHaveBeenCalledWith('files', {
        revision,
        changes: [
          {
            operation: 'set',
            name: 'cache',
            entry: { image: 'redis:7', name: 'cache2', tag: { include: '^7' } },
          },
        ],
      });
    });

    it('sends label values untouched when the label text was not edited', async () => {
      const typed: WatcherImageEntry = {
        name: 'n',
        image: 'x:1',
        labels: { 'dd.watch': 'true' },
        raw: { image: 'x:1', labels: { 'dd.watch': true } },
      };
      const wrapper = await openEditor(snapshot({ entries: [typed] }));
      await wrapper.get('[data-testid="edit-image-n"]').trigger('click');
      await wrapper.get('[data-field="image"]').setValue('x:2');
      vi.mocked(saveWatcherImages).mockResolvedValue(outcome());
      await wrapper.get('[data-testid="images-form"]').trigger('submit');
      await flushPromises();
      expect(saveWatcherImages).toHaveBeenCalledWith('files', {
        revision,
        changes: [
          { operation: 'set', name: 'n', entry: { image: 'x:2', labels: { 'dd.watch': true } } },
        ],
      });
    });

    it('falls back to the reported image when the raw map has no usable one', async () => {
      const odd: WatcherImageEntry = {
        name: 'odd',
        image: 'odd:1',
        labels: {},
        raw: { image: 5, name: 5, labels: 'nope' },
      };
      const wrapper = await openEditor(snapshot({ entries: [odd] }));
      await wrapper.get('[data-testid="edit-image-odd"]').trigger('click');
      expect((wrapper.get('[data-field="image"]').element as HTMLInputElement).value).toBe('odd:1');
      expect((wrapper.get('[data-field="name"]').element as HTMLInputElement).value).toBe('');
      expect((wrapper.get('[data-field="labels"]').element as HTMLTextAreaElement).value).toBe('');
    });

    it('drops all labels when the label text is cleared', async () => {
      const wrapper = await openEditor();
      await wrapper.get('[data-testid="edit-image-web"]').trigger('click');
      await wrapper.get('[data-field="labels"]').setValue('');
      vi.mocked(saveWatcherImages).mockResolvedValue(outcome());
      await wrapper.get('[data-testid="images-form"]').trigger('submit');
      await flushPromises();
      expect(saveWatcherImages).toHaveBeenCalledWith('files', {
        revision,
        changes: [{ operation: 'set', name: 'web', entry: { image: 'nginx:1.27', name: 'web' } }],
      });
    });
  });

  describe('remove', () => {
    it('asks first, then sends remove with the entry name', async () => {
      const wrapper = await openEditor();
      await wrapper.get('[data-testid="remove-image-web"]').trigger('click');
      expect(saveWatcherImages).not.toHaveBeenCalled();
      expect(wrapper.get('[data-testid="images-confirm-remove"]').text()).toContain('web');
      vi.mocked(saveWatcherImages).mockResolvedValue(
        outcome({ removed: ['nginx:1.27'], entries: [db] }),
      );
      await wrapper.get('[data-testid="confirm-remove-image"]').trigger('click');
      await flushPromises();
      expect(saveWatcherImages).toHaveBeenCalledWith('files', {
        revision,
        changes: [{ operation: 'remove', name: 'web' }],
      });
      expect(wrapper.findAll('[data-testid="images-entry"]')).toHaveLength(1);
      expect(wrapper.find('[data-testid="images-confirm-remove"]').exists()).toBe(false);
    });

    it('sends nothing when the confirmation is cancelled', async () => {
      const wrapper = await openEditor();
      await wrapper.get('[data-testid="remove-image-web"]').trigger('click');
      await wrapper.get('[data-testid="cancel-remove-image"]').trigger('click');
      expect(wrapper.find('[data-testid="images-confirm-remove"]').exists()).toBe(false);
      expect(saveWatcherImages).not.toHaveBeenCalled();
    });

    it('swaps an open form for the confirmation and back', async () => {
      const wrapper = await openEditor();
      await wrapper.get('[data-testid="edit-image-web"]').trigger('click');
      await wrapper.get('[data-testid="remove-image-postgres"]').trigger('click');
      expect(wrapper.find('[data-testid="images-form"]').exists()).toBe(false);
      await wrapper.get('[data-testid="edit-image-web"]').trigger('click');
      expect(wrapper.find('[data-testid="images-confirm-remove"]').exists()).toBe(false);
      expect(wrapper.find('[data-testid="images-form"]').exists()).toBe(true);
    });
  });

  describe('server errors', () => {
    it('shows per-entry problems inline and keeps the form for another try', async () => {
      const wrapper = await openEditor();
      await wrapper.get('[data-testid="add-image"]').trigger('click');
      await wrapper.get('[data-field="image"]').setValue('nginx');
      vi.mocked(saveWatcherImages).mockResolvedValue(
        outcome({
          status: 400,
          saved: false,
          applied: false,
          revision: undefined,
          entries: undefined,
          errors: [
            { change: 0, entry: 3, message: 'name must start with a letter or digit' },
            { message: 'The edit would leave an alias in the list without its anchor' },
          ],
        }),
      );
      await wrapper.get('[data-testid="images-form"]').trigger('submit');
      await flushPromises();
      const items = wrapper.findAll('[data-testid="images-errors"] li');
      expect(items.map((item) => item.text())).toEqual([
        'Entry 3: name must start with a letter or digit',
        'The edit would leave an alias in the list without its anchor',
      ]);
      expect(wrapper.find('[data-testid="images-form"]').exists()).toBe(true);
      expect(wrapper.find('[data-testid="images-result"]').exists()).toBe(false);
      expect(wrapper.find('[data-testid="images-conflict"]').exists()).toBe(false);
      expect(wrapper.find('[data-testid="reload-images"]').exists()).toBe(false);
      vi.mocked(saveWatcherImages).mockResolvedValue(outcome());
      await wrapper.get('[data-testid="images-form"]').trigger('submit');
      await flushPromises();
      expect(wrapper.find('[data-testid="images-errors"]').exists()).toBe(false);
      expect(saveWatcherImages).toHaveBeenCalledTimes(2);
    });

    it('shows a failed remove inline', async () => {
      const wrapper = await openEditor();
      await wrapper.get('[data-testid="remove-image-web"]').trigger('click');
      vi.mocked(saveWatcherImages).mockResolvedValue(
        outcome({
          status: 400,
          saved: false,
          applied: false,
          entries: undefined,
          errors: [{ change: 0, message: 'no entry is named "web"' }],
        }),
      );
      await wrapper.get('[data-testid="confirm-remove-image"]').trigger('click');
      await flushPromises();
      expect(wrapper.get('[data-testid="images-errors"]').text()).toContain('no entry is named');
      expect(wrapper.find('[data-testid="images-confirm-remove"]').exists()).toBe(true);
    });

    it('lists the problems of an invalid list file with their entry numbers', async () => {
      const wrapper = await openEditor(
        snapshot({
          writable: false,
          readOnlyReason: 'file-invalid',
          entries: [],
          errors: [{ entry: 2, message: 'image is required' }, { message: 'invalid YAML' }],
        }),
      );
      const items = wrapper.findAll('[data-testid="images-file-errors"] li');
      expect(items.map((item) => item.text())).toEqual([
        'Entry 2: image is required',
        'invalid YAML',
      ]);
      expect(wrapper.find('[data-testid="images-empty"]').exists()).toBe(false);
    });

    it.each([
      [403, 'recovery-assurance', 'recovery code'],
      [403, undefined, 'not authorized'],
      [500, undefined, 'could not be confirmed'],
    ])(
      'treats a write that threw HTTP %s %s as uncertain and requires a reload',
      async (status, reason, text) => {
        const wrapper = await openEditor();
        await wrapper.get('[data-testid="remove-image-web"]').trigger('click');
        vi.mocked(saveWatcherImages).mockRejectedValue(new WatcherImagesHttpError(status, reason));
        await wrapper.get('[data-testid="confirm-remove-image"]').trigger('click');
        await flushPromises();
        expect(wrapper.get('[role="alert"]').text()).toContain(text);
        expect(
          wrapper.get('[data-testid="remove-image-postgres"]').attributes('disabled'),
        ).toBeDefined();
        expect(wrapper.find('[data-testid="reload-images"]').exists()).toBe(true);
      },
    );

    it('treats a write that threw something else as uncertain', async () => {
      const wrapper = await openEditor();
      await wrapper.get('[data-testid="remove-image-web"]').trigger('click');
      vi.mocked(saveWatcherImages).mockRejectedValue(new Error('network'));
      await wrapper.get('[data-testid="confirm-remove-image"]').trigger('click');
      await flushPromises();
      expect(wrapper.get('[role="alert"]').text()).toContain('could not be confirmed');
    });

    it('asks for a reload when a save succeeded but returned no entries', async () => {
      const wrapper = await openEditor();
      await wrapper.get('[data-testid="remove-image-web"]').trigger('click');
      vi.mocked(saveWatcherImages).mockResolvedValue(
        outcome({ entries: undefined, revision: undefined }),
      );
      await wrapper.get('[data-testid="confirm-remove-image"]').trigger('click');
      await flushPromises();
      expect(wrapper.find('[data-testid="reload-images"]').exists()).toBe(true);
      expect(wrapper.get('[data-testid="edit-image-web"]').attributes('disabled')).toBeDefined();
    });

    it('drops a save result that arrives after the panel was closed', async () => {
      const wrapper = await openEditor();
      await wrapper.get('[data-testid="remove-image-web"]').trigger('click');
      let resolve: (value: WatcherImagesOutcome) => void = () => {};
      vi.mocked(saveWatcherImages).mockReturnValue(new Promise((done) => (resolve = done)));
      await wrapper.get('[data-testid="confirm-remove-image"]').trigger('click');
      expect(wrapper.get('[data-testid="confirm-remove-image"]').text()).toContain('Loading');
      await wrapper.get('[data-testid="close-images"]').trigger('click');
      resolve(outcome());
      await flushPromises();
      expect(wrapper.find('[data-testid="images-result"]').exists()).toBe(false);
    });

    it('drops a failed save that arrives after the panel was closed', async () => {
      const wrapper = await openEditor();
      await wrapper.get('[data-testid="remove-image-web"]').trigger('click');
      let reject: (error: unknown) => void = () => {};
      vi.mocked(saveWatcherImages).mockReturnValue(new Promise((_, fail) => (reject = fail)));
      await wrapper.get('[data-testid="confirm-remove-image"]').trigger('click');
      await wrapper.get('[data-testid="close-images"]').trigger('click');
      reject(new Error('late'));
      await flushPromises();
      expect(wrapper.find('[role="alert"]').exists()).toBe(false);
    });
  });

  describe('conflict', () => {
    it('shows a conflict message on a stale revision, locks editing and reloads on demand', async () => {
      const wrapper = await openEditor();
      await wrapper.get('[data-testid="add-image"]').trigger('click');
      await wrapper.get('[data-field="image"]').setValue('alpine');
      vi.mocked(saveWatcherImages).mockResolvedValue(
        outcome({
          status: 409,
          saved: false,
          applied: false,
          revision: 'c'.repeat(43),
          entries: undefined,
          errors: [{ message: 'The image list changed; reload the editor' }],
        }),
      );
      await wrapper.get('[data-testid="images-form"]').trigger('submit');
      await flushPromises();
      expect(wrapper.get('[data-testid="images-conflict"]').text()).toContain(
        'changed since you loaded',
      );
      expect(wrapper.find('[data-testid="images-read-only"]').exists()).toBe(false);
      expect(wrapper.get('[data-testid="edit-image-web"]').attributes('disabled')).toBeDefined();
      expect(wrapper.get('[data-testid="remove-image-web"]').attributes('disabled')).toBeDefined();
      expect(wrapper.get('[data-testid="save-image"]').attributes('disabled')).toBeDefined();
      expect(saveWatcherImages).toHaveBeenCalledTimes(1);

      const refreshed = [{ name: 'alpine', image: 'alpine', labels: {}, raw: 'alpine' }];
      vi.mocked(getWatcherImages).mockResolvedValue(
        snapshot({ revision: 'c'.repeat(43), entries: refreshed }),
      );
      await wrapper.get('[data-testid="reload-images"]').trigger('click');
      await flushPromises();
      expect(getWatcherImages).toHaveBeenCalledTimes(2);
      expect(wrapper.find('[data-testid="images-conflict"]').exists()).toBe(false);
      expect(wrapper.findAll('[data-testid="images-entry"]')).toHaveLength(1);
      expect(wrapper.find('[data-testid="images-form"]').exists()).toBe(false);
      vi.mocked(saveWatcherImages).mockResolvedValue(outcome());
      await wrapper.get('[data-testid="remove-image-alpine"]').trigger('click');
      await wrapper.get('[data-testid="confirm-remove-image"]').trigger('click');
      await flushPromises();
      expect(saveWatcherImages).toHaveBeenLastCalledWith('files', {
        revision: 'c'.repeat(43),
        changes: [{ operation: 'remove', name: 'alpine' }],
      });
    });

    it('turns a 409 that names a read-only reason into the read-only banner, not a conflict', async () => {
      const wrapper = await openEditor();
      await wrapper.get('[data-testid="remove-image-web"]').trigger('click');
      vi.mocked(saveWatcherImages).mockResolvedValue(
        outcome({
          status: 409,
          saved: false,
          applied: false,
          revision: undefined,
          entries: undefined,
          readOnlyReason: 'file-not-writable',
          errors: [{ message: 'The image list file is read-only' }],
        }),
      );
      await wrapper.get('[data-testid="confirm-remove-image"]').trigger('click');
      await flushPromises();
      expect(wrapper.find('[data-testid="images-conflict"]').exists()).toBe(false);
      expect(wrapper.get('[data-testid="images-read-only"]').text()).toContain('not writable');
      expect(wrapper.get('[data-testid="add-image"]').attributes('disabled')).toBeDefined();
      expect(wrapper.get('[data-testid="edit-image-web"]').attributes('disabled')).toBeDefined();
    });
  });

  describe('read-only banner', () => {
    it.each([
      ['read-only-filesystem', 'read-only filesystem'],
      ['file-not-writable', 'not writable'],
      ['directory-not-writable', 'create files in the list file'],
      ['file-not-replaceable', 'in use'],
      ['file-missing', 'does not exist yet'],
      ['file-too-large', 'too large'],
      ['file-invalid', 'not valid'],
      ['something-new', 'cannot be edited here'],
    ])('explains %s and disables every edit control', async (reason, text) => {
      const wrapper = await openEditor(
        snapshot({
          writable: false,
          readOnlyReason: reason,
          ...(reason === 'file-missing' || reason === 'file-too-large'
            ? { revision: undefined, entries: [] }
            : {}),
        }),
      );
      expect(wrapper.get('[data-testid="images-read-only"]').text()).toContain(text);
      expect(wrapper.get('[data-testid="add-image"]').attributes('disabled')).toBeDefined();
      for (const button of wrapper.findAll('[data-testid^="edit-image-"]')) {
        expect(button.attributes('disabled')).toBeDefined();
      }
      for (const button of wrapper.findAll('[data-testid^="remove-image-"]')) {
        expect(button.attributes('disabled')).toBeDefined();
      }
      expect(wrapper.find('[data-testid="images-form"]').exists()).toBe(false);
    });

    it('enables the controls when the list is writable', async () => {
      const wrapper = await openEditor();
      expect(wrapper.get('[data-testid="add-image"]').attributes('disabled')).toBeUndefined();
      expect(wrapper.get('[data-testid="edit-image-web"]').attributes('disabled')).toBeUndefined();
      expect(
        wrapper.get('[data-testid="remove-image-web"]').attributes('disabled'),
      ).toBeUndefined();
    });

    it('does not edit a list that is writable but came without a revision', async () => {
      const wrapper = await openEditor(snapshot({ revision: undefined }));
      expect(wrapper.get('[data-testid="add-image"]').attributes('disabled')).toBeDefined();
    });
  });

  describe('applied false', () => {
    it('warns that the watcher did not reload cleanly, after a save that did land', async () => {
      const wrapper = await openEditor();
      await wrapper.get('[data-testid="remove-image-web"]').trigger('click');
      vi.mocked(saveWatcherImages).mockResolvedValue(
        outcome({
          applied: false,
          entries: [db],
          errors: [{ message: 'The image list was saved but the watcher did not apply it' }],
        }),
      );
      await wrapper.get('[data-testid="confirm-remove-image"]').trigger('click');
      await flushPromises();
      const result = wrapper.get('[data-testid="images-result"]');
      expect(result.attributes('role')).toBe('alert');
      expect(result.text()).toContain('did not reload the list cleanly');
      expect(result.text()).toContain('saved but the watcher did not apply it');
      expect(wrapper.findAll('[data-testid="images-entry"]')).toHaveLength(1);
      expect(wrapper.find('[data-testid="images-errors"]').exists()).toBe(false);
    });

    it('shows the warning without a detail list when the server sent no errors', async () => {
      const wrapper = await openEditor();
      await wrapper.get('[data-testid="remove-image-web"]').trigger('click');
      vi.mocked(saveWatcherImages).mockResolvedValue(outcome({ applied: false, errors: [] }));
      await wrapper.get('[data-testid="confirm-remove-image"]').trigger('click');
      await flushPromises();
      expect(wrapper.get('[data-testid="images-result"]').find('li').exists()).toBe(false);
    });
  });

  describe('admin gating', () => {
    it('renders nothing for a signed-in user without the admin scope', async () => {
      setCurrentAuthority({ role: 'operator', scopes: ['read', 'write'] });
      const wrapper = mountWithPlugins(WatcherImagesEditor, { props: { name: 'files' } });
      expect(wrapper.find('[data-testid="watcher-images"]').exists()).toBe(false);
      expect(wrapper.find('[data-testid="open-images"]').exists()).toBe(false);
      expect(getWatcherImages).not.toHaveBeenCalled();
    });

    it('renders for an admin', () => {
      setCurrentAuthority({ role: 'admin', scopes: ['admin'] });
      const wrapper = mountWithPlugins(WatcherImagesEditor, { props: { name: 'files' } });
      expect(wrapper.find('[data-testid="open-images"]').exists()).toBe(true);
    });

    it('renders while the authority is still unknown', () => {
      const wrapper = mountWithPlugins(WatcherImagesEditor, { props: { name: 'files' } });
      expect(wrapper.find('[data-testid="open-images"]').exists()).toBe(true);
    });
  });
});
