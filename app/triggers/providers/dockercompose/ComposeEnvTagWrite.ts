import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { getErrorMessage } from '../../../util/error.js';
import {
  ComposeEnvTagError,
  defaultComposeEnvFileIo,
  replaceComposeEnvValue,
  resolveComposeEnvTagUpdate,
} from './ComposeEnvTag.js';
import { copyComposeFileMetadata } from './ComposeFileMetadata.js';

/**
 * Stage-only write-back of an interpolated image tag into the opt-in env file
 * (discussion #1831). It changes one value in one file and stops: no pull, no
 * recreate, no restart. The caller holds the compose file lock around it.
 */

interface ComposeEnvWriteLogger {
  warn: (message: string) => void;
  debug: (message: string) => void;
}

export interface ComposeEnvTagStageInput {
  /** Parsed compose documents of the project, in merge order. */
  composeDocuments: unknown[];
  service: string;
  newTag: string | undefined;
  /** The contained, symlink-resolved env file (see resolveContainedComposeEnvFile). */
  envFile: string;
  /** The tag the container runs now; the variable must still hold it. */
  runningTag: string | undefined;
  /** Run every check and report the change without writing it. */
  dryRun?: boolean;
  processEnv?: NodeJS.ProcessEnv;
  log: ComposeEnvWriteLogger;
}

export interface ComposeEnvTagStageResult {
  envFile: string;
  variable: string;
  previousValue: string;
  nextValue: string;
  services: string[];
  /** False when the file already held the new value, or on a dry run. */
  written: boolean;
}

export function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

/**
 * Write `text` over `filePath` through a temp file in the same directory:
 * mode and owner copied from the original, fsync, a last check that the file
 * still hashes to `expectedSha256`, then a rename. The temp file is removed
 * on every failure path.
 */
export async function writeComposeEnvFileAtomic(
  filePath: string,
  text: string,
  expectedSha256: string,
  log: ComposeEnvWriteLogger,
): Promise<void> {
  const temporaryFilePath = path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`,
  );
  let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
  try {
    handle = await fs.open(temporaryFilePath, 'wx', 0o600);
    await handle.writeFile(text, 'utf8');
    await copyComposeFileMetadata(filePath, temporaryFilePath, log);
    await handle.sync();
    await handle.close();
    handle = undefined;
    if (sha256Hex(await fs.readFile(filePath)) !== expectedSha256) {
      throw new ComposeEnvTagError(
        'env-file-drifted',
        `The env file ${filePath} changed while the update was being staged, so it was not modified.`,
      );
    }
    await fs.rename(temporaryFilePath, filePath);
  } catch (error: unknown) {
    await handle?.close().catch(() => undefined);
    await fs.unlink(temporaryFilePath).catch(() => undefined);
    if (error instanceof ComposeEnvTagError) {
      throw error;
    }
    throw new ComposeEnvTagError(
      'env-file-not-writable',
      `Cannot write the env file ${filePath}: ${getErrorMessage(error)}`,
    );
  }
}

/**
 * Re-read the env file, re-run the preview resolution on those exact bytes,
 * refuse if the variable no longer holds the tag the container runs, and
 * write the new tag. Throws ComposeEnvTagError with a stable code on refusal.
 */
export async function stageComposeEnvTagUpdate(
  input: ComposeEnvTagStageInput,
): Promise<ComposeEnvTagStageResult> {
  const { envFile, runningTag, log } = input;
  let bytes: Buffer;
  try {
    bytes = await fs.readFile(envFile);
  } catch (error: unknown) {
    throw new ComposeEnvTagError(
      'env-file-unreadable',
      `Cannot read the env file ${envFile}: ${getErrorMessage(error)}`,
    );
  }
  const text = bytes.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(bytes)) {
    // Re-encoding would rewrite bytes outside the one value being changed.
    throw new ComposeEnvTagError(
      'env-value-unsupported',
      `The env file ${envFile} is not valid UTF-8, so it cannot be edited safely.`,
    );
  }
  const resolution = await resolveComposeEnvTagUpdate(
    {
      composeDocuments: input.composeDocuments,
      service: input.service,
      newTag: input.newTag,
      envFile,
      processEnv: input.processEnv,
    },
    { readFile: async () => text, access: defaultComposeEnvFileIo.access },
  );
  if (resolution.ok === false) {
    throw new ComposeEnvTagError(resolution.code, resolution.reason);
  }

  const { variable, currentValue, nextValue, services } = resolution;
  const result = {
    envFile,
    variable,
    previousValue: currentValue,
    nextValue,
    services,
  };
  if (currentValue === nextValue) {
    return { ...result, written: false };
  }
  if (currentValue !== runningTag) {
    throw new ComposeEnvTagError(
      'env-file-drifted',
      `${variable} in ${envFile} is ${currentValue}, but the container runs ${runningTag}; the env file changed after this update was detected, so it was not modified.`,
    );
  }
  if (input.dryRun === true) {
    return { ...result, written: false };
  }

  // The resolution found exactly one supported definition, so a replacement exists.
  const nextText = replaceComposeEnvValue(text, variable, nextValue) as string;
  await writeComposeEnvFileAtomic(envFile, nextText, sha256Hex(bytes), log);
  return { ...result, written: true };
}
