import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSbomStorage } from './sbom-storage.js';

const VALID_DIGEST = `sha256:${'ab'.repeat(32)}`;
const FORMAT = 'spdx-json' as const;
const IMAGE = 'registry.example/app:latest';

const realOpen = fs.promises.open.bind(fs.promises);
const realMkdir = fs.promises.mkdir.bind(fs.promises);
const realLstat = fs.promises.lstat.bind(fs.promises);
const realLstatSync = fs.lstatSync.bind(fs) as (target: fs.PathLike) => fs.Stats;
const realRename = fs.promises.rename.bind(fs.promises);

function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function errnoError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: simulated failure`), { code });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function tempFiles(rootDir: string): string[] {
  return fs
    .readdirSync(rootDir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.includes('.tmp-'))
    .map((entry) => path.join(entry.parentPath, entry.name));
}

function writeInput(document: unknown, extra: Record<string, unknown> = {}) {
  return { subjectDigest: VALID_DIGEST, image: IMAGE, format: FORMAT, document, ...extra };
}

function contentPath(rootDir: string, document: unknown): string {
  const subject = sha256(VALID_DIGEST);
  return path.join(rootDir, 'sbom', subject, sha256(JSON.stringify(document)), `${FORMAT}.json`);
}

describe('SBOM storage mutation pins', () => {
  let rootDir: string;
  const cleanup: string[] = [];

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'drydock-sbom-mutants-'));
    cleanup.push(rootDir);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const dir of cleanup.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('subject digest detection', () => {
    test.each([
      ['a prefix before the digest', `x${VALID_DIGEST}`],
      ['trailing characters after the digest', `${VALID_DIGEST}00`],
      ['a prefix with a space', `foo ${VALID_DIGEST}`],
      ['a trailing space', `${VALID_DIGEST} `],
    ])('falls back to the content address for %s', async (_label, subjectDigest) => {
      const storage = createSbomStorage({ rootDir });
      const document = { value: 1 };

      const fallback = await storage.writeDocument({ image: IMAGE, format: FORMAT, document });
      const odd = await storage.writeDocument(writeInput(document, { subjectDigest }));

      expect(odd.key).toBe(fallback.key);
    });

    test.each([
      ['an array wrapping a digest', [VALID_DIGEST]],
      ['an object that stringifies to a digest', { toString: () => VALID_DIGEST }],
    ])('ignores %s instead of treating it as a digest', async (_label, subjectDigest) => {
      const storage = createSbomStorage({ rootDir });
      const document = { value: 2 };

      const fallback = await storage.writeDocument({ image: IMAGE, format: FORMAT, document });
      const odd = await storage.writeDocument(
        writeInput(document, { subjectDigest: subjectDigest as never }),
      );

      expect(odd.key).toBe(fallback.key);
    });

    test('derives the directory from the lower-cased digest', async () => {
      const storage = createSbomStorage({ rootDir });

      const ref = await storage.writeDocument(
        writeInput({ value: 3 }, { subjectDigest: `sha256:${'AB'.repeat(32)}` }),
      );

      expect(ref.key.split('/')[1]).toBe(sha256(VALID_DIGEST));
    });
  });

  describe('ref validation', () => {
    async function writeOne(storage = createSbomStorage({ rootDir })) {
      const ref = await storage.writeDocument(writeInput({ ok: true }));
      return { storage, ref };
    }

    test.each([
      ['leading junk', (sha: string) => `z${sha}`],
      ['trailing junk', (sha: string) => `${sha}0`],
      ['uppercase hex', (sha: string) => sha.toUpperCase()],
    ])('rejects a checksum with %s', async (_label, mutate) => {
      const { storage, ref } = await writeOne();

      await expect(
        storage.readDocument({ ...ref, sha256: mutate(ref.sha256) }, FORMAT),
      ).rejects.toThrow('Invalid SBOM document ref');
    });

    test('rejects a non-string checksum that stringifies to valid hex', async () => {
      const { storage, ref } = await writeOne();
      const sha256Like = { toString: () => ref.sha256 };

      await expect(
        storage.readDocument({ ...ref, sha256: sha256Like as never }, FORMAT),
      ).rejects.toThrow('Invalid SBOM document ref');
    });

    test('rejects a function carrying valid ref fields', async () => {
      const { storage, ref } = await writeOne();
      const functionRef = Object.assign(() => undefined, ref);

      await expect(storage.readDocument(functionRef as never, FORMAT)).rejects.toThrow(
        'Invalid SBOM document ref',
      );
    });

    test('rejects a key with a path prefix even when the file exists inside the root', async () => {
      const { storage, ref } = await writeOne();
      const prefixedKey = `nested/${ref.key}`;
      fs.mkdirSync(path.dirname(path.join(rootDir, prefixedKey)), { recursive: true });
      fs.copyFileSync(path.join(rootDir, ref.key), path.join(rootDir, prefixedKey));

      await expect(storage.readDocument({ ...ref, key: prefixedKey }, FORMAT)).rejects.toThrow(
        'Invalid SBOM document ref',
      );
    });

    test('rejects a key with a traversing suffix that lands on another file in the storage root', async () => {
      const { storage, ref } = await writeOne();
      const traversingKey = `${ref.key}/../../../probe.json`;
      fs.copyFileSync(path.join(rootDir, ref.key), path.join(rootDir, 'sbom', 'probe.json'));

      await expect(storage.readDocument({ ...ref, key: traversingKey }, FORMAT)).rejects.toThrow(
        'Invalid SBOM document ref',
      );
    });

    test('rejects a key with trailing characters after the file name', async () => {
      const { storage, ref } = await writeOne();
      const suffixedKey = `${ref.key}.bak`;
      fs.copyFileSync(path.join(rootDir, ref.key), path.join(rootDir, suffixedKey));

      await expect(storage.readDocument({ ...ref, key: suffixedKey }, FORMAT)).rejects.toThrow(
        'Invalid SBOM document ref',
      );
    });

    test('accepts a zero byte count as a valid ref and fails on the size mismatch instead', async () => {
      const { storage, ref } = await writeOne();

      await expect(storage.readDocument({ ...ref, bytes: 0 }, FORMAT)).rejects.toThrow(
        'SBOM document size mismatch',
      );
    });

    test('accepts documents of exactly maxDocumentBytes on write and read', async () => {
      const document = { a: 'xxxxxxxx' };
      const size = Buffer.byteLength(JSON.stringify(document));
      const storage = createSbomStorage({ rootDir, maxDocumentBytes: size });

      const ref = await storage.writeDocument(writeInput(document));

      expect(ref.bytes).toBe(size);
      await expect(storage.readDocument(ref, FORMAT)).resolves.toEqual(document);
    });

    test('rejects a document one byte over maxDocumentBytes and a ref one byte over', async () => {
      const document = { a: 'xxxxxxxx' };
      const size = Buffer.byteLength(JSON.stringify(document));
      const storage = createSbomStorage({ rootDir, maxDocumentBytes: size - 1 });

      await expect(storage.writeDocument(writeInput(document))).rejects.toThrow(
        `SBOM document exceeds maximum size of ${size - 1} bytes`,
      );

      const wide = createSbomStorage({ rootDir, maxDocumentBytes: size });
      const ref = await wide.writeDocument(writeInput(document));
      await expect(storage.readDocument(ref, FORMAT)).rejects.toThrow('Invalid SBOM document ref');
    });
  });

  describe('canonicalization failures', () => {
    test('rejects a document that stringifies but overflows the stack while key-sorting', async () => {
      const storage = createSbomStorage({ rootDir });
      let reached = false;

      for (let depth = 2000; depth < 400000; depth = Math.floor(depth * 1.5)) {
        const document: Record<string, unknown> = {};
        let cursor = document;
        for (let level = 0; level < depth; level += 1) {
          const child: Record<string, unknown> = {};
          cursor.a = child;
          cursor = child;
        }
        try {
          JSON.stringify(document);
          JSON.parse(JSON.stringify(document));
        } catch {
          break;
        }
        const outcome = await storage.writeDocument(writeInput(document)).then(
          () => undefined,
          (error: Error) => error,
        );
        if (outcome) {
          expect(outcome.message).toBe('Invalid SBOM JSON document');
          reached = true;
          break;
        }
      }

      expect(reached).toBe(true);
    });
  });

  describe('existing documents at the content-addressed path', () => {
    test('keeps an existing valid blob and returns its own checksum', async () => {
      const document = { generated: 'new' };
      const targetPath = contentPath(rootDir, document);
      const existing = JSON.stringify({ generated: 'old' });
      fs.mkdirSync(path.dirname(targetPath), { recursive: true, mode: 0o700 });
      fs.writeFileSync(targetPath, existing, { mode: 0o600 });
      const storage = createSbomStorage({ rootDir });

      const ref = await storage.writeDocument(writeInput(document));

      expect(ref).toEqual({
        key: path.relative(rootDir, targetPath).split(path.sep).join('/'),
        sha256: sha256(existing),
        bytes: Buffer.byteLength(existing),
      });
      expect(fs.readFileSync(targetPath, 'utf8')).toBe(existing);
    });

    test('keeps an existing valid blob that is exactly maxDocumentBytes', async () => {
      const document = { generated: 'new' };
      const targetPath = contentPath(rootDir, document);
      const existing = JSON.stringify({ generated: 'old' });
      fs.mkdirSync(path.dirname(targetPath), { recursive: true, mode: 0o700 });
      fs.writeFileSync(targetPath, existing, { mode: 0o600 });
      const storage = createSbomStorage({
        rootDir,
        maxDocumentBytes: Buffer.byteLength(existing),
      });

      const ref = await storage.writeDocument(writeInput(document));

      expect(ref.sha256).toBe(sha256(existing));
      expect(fs.readFileSync(targetPath, 'utf8')).toBe(existing);
    });

    test('replaces an oversized blob even when it is valid JSON', async () => {
      const document = { ok: true };
      const targetPath = contentPath(rootDir, document);
      const oversized = JSON.stringify('x'.repeat(40));
      fs.mkdirSync(path.dirname(targetPath), { recursive: true, mode: 0o700 });
      fs.writeFileSync(targetPath, oversized, { mode: 0o600 });
      const storage = createSbomStorage({ rootDir, maxDocumentBytes: 32 });

      const ref = await storage.writeDocument(writeInput(document));

      expect(ref.bytes).toBe(Buffer.byteLength(JSON.stringify(document)));
      expect(fs.readFileSync(targetPath, 'utf8')).toBe(JSON.stringify(document));
    });

    test('propagates an unexpected open failure instead of overwriting the blob', async () => {
      const storage = createSbomStorage({ rootDir });
      const ref = await storage.writeDocument(writeInput({ ok: true }));
      const targetPath = path.join(rootDir, ref.key);
      vi.spyOn(fs.promises, 'open').mockImplementation(((
        target: fs.PathLike,
        ...rest: unknown[]
      ) =>
        target === targetPath
          ? Promise.reject(errnoError('EACCES'))
          : (realOpen as (...args: unknown[]) => unknown)(target, ...rest)) as never);

      await expect(storage.writeDocument(writeInput({ ok: true }))).rejects.toThrow('EACCES');
    });

    test('rejects an opened target that turns out not to be a regular file', async () => {
      const storage = createSbomStorage({ rootDir });
      const ref = await storage.writeDocument(writeInput({ ok: true }));
      const targetPath = path.join(rootDir, ref.key);
      vi.spyOn(fs.promises, 'open').mockImplementation((async (
        target: fs.PathLike,
        ...rest: unknown[]
      ) => {
        const handle = await (realOpen as (...args: unknown[]) => Promise<fs.promises.FileHandle>)(
          target,
          ...rest,
        );
        if (target === targetPath) {
          vi.spyOn(handle, 'stat').mockResolvedValue({ isFile: () => false, size: 1 } as never);
        }
        return handle;
      }) as never);

      await expect(storage.writeDocument(writeInput({ ok: true }))).rejects.toThrow(
        'SBOM document must be a regular file',
      );
    });

    test('closes the handle used to inspect an existing blob', async () => {
      const storage = createSbomStorage({ rootDir });
      const ref = await storage.writeDocument(writeInput({ ok: true }));
      const targetPath = path.join(rootDir, ref.key);
      const closes: Array<ReturnType<typeof vi.fn>> = [];
      vi.spyOn(fs.promises, 'open').mockImplementation((async (
        target: fs.PathLike,
        ...rest: unknown[]
      ) => {
        const handle = await (realOpen as (...args: unknown[]) => Promise<fs.promises.FileHandle>)(
          target,
          ...rest,
        );
        if (target === targetPath) {
          closes.push(vi.spyOn(handle, 'close') as never);
        }
        return handle;
      }) as never);

      await storage.writeDocument(writeInput({ ok: true }));

      expect(closes).toHaveLength(1);
      expect(closes[0]).toHaveBeenCalledTimes(1);
    });
  });

  describe('storage directory creation', () => {
    test('creates a missing nested storage root', async () => {
      const nestedRoot = path.join(rootDir, 'a', 'b', 'c');
      const storage = createSbomStorage({ rootDir: nestedRoot });

      const ref = await storage.writeDocument(writeInput({ ok: true }));

      await expect(storage.readDocument(ref, FORMAT)).resolves.toEqual({ ok: true });
      expect(fs.statSync(nestedRoot).mode & 0o777).toBe(0o700);
    });

    test('creates the root recursively and every nested directory privately and non-recursively', async () => {
      const mkdir = vi.spyOn(fs.promises, 'mkdir');
      const storage = createSbomStorage({ rootDir });

      const ref = await storage.writeDocument(writeInput({ ok: true }));

      const documentDirectory = path.dirname(path.join(rootDir, ref.key));
      expect(mkdir.mock.calls).toEqual([
        [rootDir, { mode: 0o700, recursive: true }],
        [path.join(rootDir, 'sbom'), { mode: 0o700, recursive: false }],
        [path.dirname(documentDirectory), { mode: 0o700, recursive: false }],
        [documentDirectory, { mode: 0o700, recursive: false }],
      ]);
    });

    test('propagates a mkdir failure that is not EEXIST', async () => {
      vi.spyOn(fs.promises, 'mkdir').mockImplementation(((
        target: fs.PathLike,
        ...rest: unknown[]
      ) =>
        target === rootDir
          ? Promise.reject(errnoError('EACCES'))
          : (realMkdir as (...args: unknown[]) => unknown)(target, ...rest)) as never);
      const storage = createSbomStorage({ rootDir });

      await expect(storage.writeDocument(writeInput({ ok: true }))).rejects.toThrow('EACCES');
    });

    test('propagates an unexpected lstat failure on an existing storage path', async () => {
      const sbomPath = path.join(rootDir, 'sbom');
      vi.spyOn(fs, 'lstatSync').mockImplementation(((target: fs.PathLike) => {
        if (target === sbomPath) {
          throw errnoError('EACCES');
        }
        return realLstatSync(target);
      }) as never);
      const mkdir = vi.spyOn(fs.promises, 'mkdir');
      const storage = createSbomStorage({ rootDir });

      await expect(storage.writeDocument(writeInput({ ok: true }))).rejects.toThrow('EACCES');
      expect(mkdir).not.toHaveBeenCalledWith(sbomPath, expect.anything());
    });

    test('checks a symlinked storage directory before trying to create it', async () => {
      const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'drydock-sbom-outside-'));
      cleanup.push(outside);
      const sbomPath = path.join(rootDir, 'sbom');
      fs.symlinkSync(outside, sbomPath, 'dir');
      const mkdir = vi.spyOn(fs.promises, 'mkdir');
      const storage = createSbomStorage({ rootDir });

      await expect(storage.writeDocument(writeInput({ ok: true }))).rejects.toThrow(
        'SBOM storage path must not be a symbolic link',
      );
      expect(mkdir).not.toHaveBeenCalledWith(sbomPath, expect.anything());
    });

    test('checks a non-directory storage path before trying to create it', async () => {
      const fileRoot = path.join(rootDir, 'root-file');
      fs.writeFileSync(fileRoot, 'not a directory');
      const mkdir = vi.spyOn(fs.promises, 'mkdir');
      const storage = createSbomStorage({ rootDir: fileRoot });

      await expect(storage.writeDocument(writeInput({ ok: true }))).rejects.toThrow(
        'SBOM storage parent must be a directory',
      );
      expect(mkdir).not.toHaveBeenCalled();
    });

    test('rejects a storage directory swapped for a symlink after creation', async () => {
      const sbomPath = path.join(rootDir, 'sbom');
      vi.spyOn(fs.promises, 'lstat').mockImplementation(((target: fs.PathLike) =>
        target === sbomPath
          ? Promise.resolve({ isSymbolicLink: () => true, isDirectory: () => false })
          : (realLstat as (...args: unknown[]) => unknown)(target)) as never);
      const storage = createSbomStorage({ rootDir });

      await expect(storage.writeDocument(writeInput({ ok: true }))).rejects.toThrow(
        'SBOM storage path must not be a symbolic link',
      );
    });

    test('rejects a storage directory swapped for a file after creation', async () => {
      const sbomPath = path.join(rootDir, 'sbom');
      vi.spyOn(fs.promises, 'lstat').mockImplementation(((target: fs.PathLike) =>
        target === sbomPath
          ? Promise.resolve({ isSymbolicLink: () => false, isDirectory: () => false })
          : (realLstat as (...args: unknown[]) => unknown)(target)) as never);
      const storage = createSbomStorage({ rootDir });

      await expect(storage.writeDocument(writeInput({ ok: true }))).rejects.toThrow(
        'SBOM storage parent must be a directory',
      );
    });

    test('stops walking up at the filesystem root when no ancestor exists', async () => {
      const nestedRoot = path.join(rootDir, 'a', 'b');
      const ancestors = new Set<string>();
      for (
        let current = path.dirname(nestedRoot);
        !ancestors.has(current);
        current = path.dirname(current)
      ) {
        ancestors.add(current);
      }
      const rootCalls = new Map<string, number>();
      vi.spyOn(fs.promises, 'lstat').mockImplementation(((target: fs.PathLike) => {
        const key = String(target);
        if (!ancestors.has(key)) {
          return (realLstat as (...args: unknown[]) => unknown)(target);
        }
        const calls = (rootCalls.get(key) ?? 0) + 1;
        rootCalls.set(key, calls);
        return calls > 25
          ? (realLstat as (...args: unknown[]) => unknown)(target)
          : Promise.reject(errnoError('ENOENT'));
      }) as never);
      const storage = createSbomStorage({ rootDir: nestedRoot });

      const ref = await storage.writeDocument(writeInput({ ok: true }));

      expect(ref.bytes).toBeGreaterThan(0);
      expect(rootCalls.get(path.parse(nestedRoot).root)).toBe(1);
    });
  });

  describe('document target checks', () => {
    test('does not open a directory sitting at the document path', async () => {
      const storage = createSbomStorage({ rootDir });
      const ref = await storage.writeDocument(writeInput({ ok: true }));
      const targetPath = path.join(rootDir, ref.key);
      fs.rmSync(targetPath);
      fs.mkdirSync(targetPath);
      const open = vi.spyOn(fs.promises, 'open');

      await expect(storage.writeDocument(writeInput({ ok: true }))).rejects.toThrow(
        'SBOM document must be a regular file',
      );
      expect(open).not.toHaveBeenCalledWith(targetPath, expect.anything());
    });

    test('propagates an unexpected lstat failure on the document target', async () => {
      const storage = createSbomStorage({ rootDir });
      const ref = await storage.writeDocument(writeInput({ ok: true }));
      const targetPath = path.join(rootDir, ref.key);
      vi.spyOn(fs.promises, 'lstat').mockImplementation(((target: fs.PathLike) =>
        target === targetPath
          ? Promise.reject(errnoError('EACCES'))
          : (realLstat as (...args: unknown[]) => unknown)(target)) as never);

      await expect(storage.writeDocument(writeInput({ ok: true }))).rejects.toThrow('EACCES');
    });

    test('propagates an unexpected lstat failure while checking the read root', async () => {
      const storage = createSbomStorage({ rootDir });
      const ref = await storage.writeDocument(writeInput({ ok: true }));
      vi.spyOn(fs.promises, 'lstat').mockImplementation(((target: fs.PathLike) =>
        target === rootDir
          ? Promise.reject(errnoError('EACCES'))
          : (realLstat as (...args: unknown[]) => unknown)(target)) as never);

      await expect(storage.readDocument(ref, FORMAT)).rejects.toThrow('EACCES');
    });
  });

  describe('writing', () => {
    test('syncs the document directory after the rename', async () => {
      const syncs: Array<{ target: fs.PathLike; sync: ReturnType<typeof vi.fn> }> = [];
      vi.spyOn(fs.promises, 'open').mockImplementation((async (
        target: fs.PathLike,
        ...rest: unknown[]
      ) => {
        const handle = await (realOpen as (...args: unknown[]) => Promise<fs.promises.FileHandle>)(
          target,
          ...rest,
        );
        syncs.push({ target, sync: vi.spyOn(handle, 'sync') as never });
        return handle;
      }) as never);
      const storage = createSbomStorage({ rootDir });

      const ref = await storage.writeDocument(writeInput({ ok: true }));

      const documentDirectory = path.dirname(path.join(rootDir, ref.key));
      const directorySync = syncs.find((entry) => entry.target === documentDirectory);
      expect(directorySync).toBeDefined();
      expect(directorySync?.sync).toHaveBeenCalledTimes(1);
    });

    test('still succeeds when the document directory cannot be opened for sync', async () => {
      const storage = createSbomStorage({ rootDir });
      const probe = await storage.writeDocument(writeInput({ ok: true }));
      const documentDirectory = path.dirname(path.join(rootDir, probe.key));
      fs.rmSync(path.join(rootDir, probe.key));
      vi.spyOn(fs.promises, 'open').mockImplementation(((
        target: fs.PathLike,
        ...rest: unknown[]
      ) =>
        target === documentDirectory
          ? Promise.reject(errnoError('EINVAL'))
          : (realOpen as (...args: unknown[]) => unknown)(target, ...rest)) as never);

      await expect(storage.writeDocument(writeInput({ ok: true }))).resolves.toEqual(probe);
    });

    test('serializes concurrent writers of the same key so only one creates a temp file', async () => {
      vi.spyOn(fs.promises, 'rename').mockImplementation((async (...args: unknown[]) => {
        await sleep(40);
        return (realRename as (...a: unknown[]) => Promise<void>)(...args);
      }) as never);
      const tempOpens: string[] = [];
      vi.spyOn(fs.promises, 'open').mockImplementation(((
        target: fs.PathLike,
        ...rest: unknown[]
      ) => {
        if (rest[1] === 0o600) {
          tempOpens.push(String(target));
        }
        return (realOpen as (...args: unknown[]) => unknown)(target, ...rest);
      }) as never);
      const storage = createSbomStorage({ rootDir });

      const refs = await Promise.all(
        Array.from({ length: 6 }, () => storage.writeDocument(writeInput({ ok: true }))),
      );

      expect(new Set(refs.map((ref) => ref.key)).size).toBe(1);
      expect(tempOpens).toHaveLength(1);
    });

    test('keeps later writers queued behind an in-flight writer after an earlier one finished', async () => {
      let renameCalls = 0;
      let signalSecondRename: () => void = () => undefined;
      const secondRenameStarted = new Promise<void>((resolve) => {
        signalSecondRename = resolve;
      });
      let releaseSecondRename: () => void = () => undefined;
      const secondRenameGate = new Promise<void>((resolve) => {
        releaseSecondRename = resolve;
      });
      vi.spyOn(fs.promises, 'rename').mockImplementation((async (...args: unknown[]) => {
        renameCalls += 1;
        if (renameCalls === 1) {
          throw errnoError('EIO');
        }
        signalSecondRename();
        await secondRenameGate;
        return (realRename as (...a: unknown[]) => Promise<void>)(...args);
      }) as never);
      const tempOpens: string[] = [];
      vi.spyOn(fs.promises, 'open').mockImplementation(((
        target: fs.PathLike,
        ...rest: unknown[]
      ) => {
        if (rest[1] === 0o600) {
          tempOpens.push(String(target));
        }
        return (realOpen as (...args: unknown[]) => unknown)(target, ...rest);
      }) as never);
      const storage = createSbomStorage({ rootDir });

      const first = storage.writeDocument(writeInput({ ok: true })).catch((error: Error) => error);
      const second = storage.writeDocument(writeInput({ ok: true }));
      await first;
      await secondRenameStarted;
      const third = storage.writeDocument(writeInput({ ok: true }));
      await sleep(120);
      releaseSecondRename();
      const [secondRef, thirdRef] = await Promise.all([second, third]);

      expect(secondRef).toEqual(thirdRef);
      expect(tempOpens).toHaveLength(2);
    });

    test('closes the temp handle and removes the temp file when writing fails', async () => {
      const handles: Array<{ close: ReturnType<typeof vi.fn> }> = [];
      vi.spyOn(fs.promises, 'open').mockImplementation((async (
        target: fs.PathLike,
        ...rest: unknown[]
      ) => {
        const handle = await (realOpen as (...args: unknown[]) => Promise<fs.promises.FileHandle>)(
          target,
          ...rest,
        );
        if (rest[1] === 0o600) {
          vi.spyOn(handle, 'writeFile').mockRejectedValue(new Error('disk full'));
          handles.push({ close: vi.spyOn(handle, 'close') as never });
        }
        return handle;
      }) as never);
      const rm = vi.spyOn(fs.promises, 'rm');
      const storage = createSbomStorage({ rootDir });

      await expect(storage.writeDocument(writeInput({ ok: true }))).rejects.toThrow('disk full');

      expect(handles).toHaveLength(1);
      expect(handles[0].close).toHaveBeenCalledTimes(1);
      expect(tempFiles(rootDir)).toEqual([]);
      expect(rm).toHaveBeenCalledWith(expect.stringContaining('.tmp-'), { force: true });
    });

    test('removes the temp file when the final rename fails', async () => {
      vi.spyOn(fs.promises, 'rename').mockRejectedValue(errnoError('EIO'));
      const storage = createSbomStorage({ rootDir });

      await expect(storage.writeDocument(writeInput({ ok: true }))).rejects.toThrow('EIO');

      expect(tempFiles(rootDir)).toEqual([]);
    });
  });

  describe('reading', () => {
    async function writeAndSpy() {
      const storage = createSbomStorage({ rootDir });
      const ref = await storage.writeDocument(writeInput({ ok: true }));
      const targetPath = path.join(rootDir, ref.key);
      const spies: { readFile?: ReturnType<typeof vi.fn> } = {};
      return { storage, ref, targetPath, spies };
    }

    function spyOnTargetOpen(
      targetPath: string,
      onHandle: (handle: fs.promises.FileHandle) => void,
    ) {
      vi.spyOn(fs.promises, 'open').mockImplementation((async (
        target: fs.PathLike,
        ...rest: unknown[]
      ) => {
        const handle = await (realOpen as (...args: unknown[]) => Promise<fs.promises.FileHandle>)(
          target,
          ...rest,
        );
        if (target === targetPath) {
          onHandle(handle);
        }
        return handle;
      }) as never);
    }

    test('does not read the file when the on-disk size differs from the ref', async () => {
      const { storage, ref, targetPath, spies } = await writeAndSpy();
      spyOnTargetOpen(targetPath, (handle) => {
        spies.readFile = vi.spyOn(handle, 'readFile') as never;
      });

      await expect(storage.readDocument({ ...ref, bytes: ref.bytes + 1 }, FORMAT)).rejects.toThrow(
        'SBOM document size mismatch',
      );
      expect(spies.readFile).toBeDefined();
      expect(spies.readFile).not.toHaveBeenCalled();
    });

    test('reports a size mismatch when the file changes length between stat and read', async () => {
      const { storage, ref, targetPath } = await writeAndSpy();
      const replacement = JSON.stringify({ ok: true, grown: 'later' });
      fs.writeFileSync(targetPath, replacement, { mode: 0o600 });
      spyOnTargetOpen(targetPath, (handle) => {
        const realStat = handle.stat.bind(handle);
        vi.spyOn(handle, 'stat').mockImplementation((async () =>
          Object.create(await realStat(), { size: { value: ref.bytes } })) as never);
      });

      await expect(storage.readDocument(ref, FORMAT)).rejects.toThrow(
        'SBOM document size mismatch',
      );
    });

    test('closes the handle after a successful read and after a failed one', async () => {
      const { storage, ref, targetPath } = await writeAndSpy();
      const closes: Array<ReturnType<typeof vi.fn>> = [];
      spyOnTargetOpen(targetPath, (handle) => {
        closes.push(vi.spyOn(handle, 'close') as never);
      });

      await expect(storage.readDocument(ref, FORMAT)).resolves.toEqual({ ok: true });
      await expect(
        storage.readDocument({ ...ref, sha256: '0'.repeat(64) }, FORMAT),
      ).rejects.toThrow('SBOM document checksum mismatch');

      expect(closes).toHaveLength(2);
      for (const close of closes) {
        expect(close).toHaveBeenCalledTimes(1);
      }
    });
  });

  describe('directory sync handle', () => {
    test('closes the directory handle after syncing it, and when the sync fails', async () => {
      const storage = createSbomStorage({ rootDir });
      const directoryHandles: Array<{
        sync: ReturnType<typeof vi.fn>;
        close: ReturnType<typeof vi.fn>;
      }> = [];
      let failSync = false;
      vi.spyOn(fs.promises, 'open').mockImplementation(async (target, flags, mode) => {
        if (flags === fs.constants.O_RDONLY) {
          const fake = {
            sync: vi.fn(async () => {
              if (failSync) {
                throw errnoError('EINVAL');
              }
            }),
            close: vi.fn(async () => undefined),
          };
          directoryHandles.push(fake);
          return fake as never;
        }
        return realOpen(target, flags as never, mode);
      });

      await storage.writeDocument(writeInput({ n: 1 }));
      failSync = true;
      await expect(storage.writeDocument(writeInput({ n: 2 }))).resolves.toMatchObject({
        bytes: expect.any(Number),
      });

      expect(directoryHandles.length).toBeGreaterThanOrEqual(2);
      for (const handle of directoryHandles) {
        expect(handle.sync).toHaveBeenCalledTimes(1);
        expect(handle.close).toHaveBeenCalledTimes(1);
      }
    });
  });
});
