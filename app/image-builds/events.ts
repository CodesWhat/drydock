/**
 * Turns the two builders' output streams into steps, log lines, warnings, the
 * image ID and what the build resolved. dockerode's own progress helpers are not
 * used: they miss errors and cannot redact.
 */
import { findStepLines, type Instruction } from './dockerfile.js';
import type { BuildJournal } from './journal.js';
import {
  decodeFields,
  getAllBytes,
  getBytes,
  getNumber,
  getString,
  type ProtoField,
} from './protobuf.js';
import type { BuildStep, LineRange, StepState, StepWarning } from './types.js';

export interface ResolvedBase {
  reference: string;
  digest: string | null;
}

export interface BuildOutput {
  handle(event: unknown): void;
  /** Settle steps the daemon left open. */
  finish(failed: boolean): void;
  imageId: string | undefined;
  gitCommit: string | null;
  errorLines: LineRange | null;
  bases: ResolvedBase[];
}

const MAX_WARNINGS_PER_STEP = 50;
const MAX_COMMIT_LOG = 8 * 1024;
const GIT_SOURCE_STEP = '[internal] load git source ';
const FROM_STEP = /^(?:\[[^\]]*\] )?FROM (\S+?)(?:@(sha256:[0-9a-f]{64}))?$/;
const COMMIT = /^([0-9a-f]{40}|[0-9a-f]{64})(?:\t\S+)?$/gm;
const CLASSIC_STEP = /^Step (\d+)\/(\d+) : ([\s\S]*?)\s*$/;

function newStep(id: string): BuildStep {
  return {
    id,
    name: id,
    state: 'pending',
    startedAt: null,
    finishedAt: null,
    error: null,
    lines: null,
    warnings: [],
  };
}

function readTime(fields: ProtoField[], field: number): string | null {
  const bytes = getBytes(fields, field);
  if (!bytes) {
    return null;
  }
  const time = decodeFields(bytes);
  const milliseconds = getNumber(time, 1) * 1000 + Math.floor(getNumber(time, 2) / 1_000_000);
  return new Date(Math.min(milliseconds, 8.64e15)).toISOString();
}

function readLine(range: ProtoField[], field: number): number {
  const position = getBytes(range, field);
  return position ? getNumber(decodeFields(position), 1) : 0;
}

function readLines(ranges: Buffer[]): LineRange | null {
  const lines = ranges.flatMap((range) => {
    const fields = decodeFields(range);
    const start = readLine(fields, 1);
    return start > 0 ? [start, Math.max(start, readLine(fields, 2))] : [];
  });
  return lines.length === 0 ? null : { start: Math.min(...lines), end: Math.max(...lines) };
}

abstract class Output implements BuildOutput {
  imageId: string | undefined;

  gitCommit: string | null = null;

  errorLines: LineRange | null = null;

  bases: ResolvedBase[] = [];

  constructor(
    protected readonly journal: BuildJournal,
    protected readonly instructions: readonly Instruction[],
  ) {}

  abstract handle(event: unknown): void;

  protected save(step: BuildStep): void {
    if (step.state === 'failed' && step.lines) {
      this.errorLines = step.lines;
    }
    this.journal.setStep(step);
  }

  finish(failed: boolean): void {
    for (const step of this.journal.getSteps()) {
      this.journal.endStep(step.id);
      if (step.state === 'running') {
        this.save({
          ...step,
          state: failed ? 'failed' : 'done',
          finishedAt: new Date().toISOString(),
        });
      }
    }
  }

  protected stepName(name: string): { name: string; lines: LineRange | null } {
    return {
      name: this.journal.clean(name.replaceAll('\n', ' ')),
      lines: findStepLines(this.instructions, name),
    };
  }
}

class BuildKitOutput extends Output {
  private readonly gitSteps = new Set<string>();

  private gitLog = '';

  handle(event: unknown): void {
    const { id, aux } = (event ?? {}) as { id?: unknown; aux?: unknown };
    if (id === 'moby.image.id') {
      this.imageId = (aux as { ID?: string } | undefined)?.ID;
    } else if (id === 'moby.buildkit.trace' && typeof aux === 'string') {
      this.readStatus(decodeFields(Buffer.from(aux, 'base64')));
    }
  }

  private readStatus(status: ProtoField[]): void {
    const finished = getAllBytes(status, 1)
      .map((vertex) => this.readVertex(decodeFields(vertex)))
      .filter((step) => step.finishedAt !== null)
      .map((step) => step.id);
    for (const entry of getAllBytes(status, 3)) {
      this.readLog(decodeFields(entry));
    }
    for (const id of finished) {
      this.journal.endStep(id);
    }
    for (const warning of getAllBytes(status, 4)) {
      this.readWarning(decodeFields(warning));
    }
  }

  private readVertex(vertex: ProtoField[]): BuildStep {
    const id = getString(vertex, 1);
    const previous = this.journal.getStep(id) ?? newStep(id);
    const name = getString(vertex, 3);
    const started = readTime(vertex, 5);
    const completed = readTime(vertex, 6);
    const error = getString(vertex, 7);
    let state: StepState = previous.state;
    if (error || previous.state === 'failed') {
      state = 'failed';
    } else if (completed) {
      state = getNumber(vertex, 4) ? 'cached' : 'done';
    } else if (started) {
      state = 'running';
    }
    const step: BuildStep = {
      ...previous,
      ...(name === '' ? {} : this.stepName(name)),
      state,
      startedAt: previous.startedAt ?? started,
      finishedAt: completed ?? (started ? null : previous.finishedAt),
      error: error ? this.journal.clean(error) : previous.error,
    };
    this.save(step);
    this.readBase(name);
    if (name.startsWith(GIT_SOURCE_STEP)) {
      this.gitSteps.add(id);
    }
    return step;
  }

  private readBase(name: string): void {
    const from = FROM_STEP.exec(name);
    if (!from) {
      return;
    }
    const [, reference, digest = null] = from;
    const known = this.bases.find((base) => base.reference === reference);
    if (!known) {
      this.bases.push({ reference, digest });
    } else {
      known.digest ??= digest;
    }
  }

  private readLog(entry: ProtoField[]): void {
    const id = getString(entry, 1);
    const message = getBytes(entry, 4) ?? Buffer.alloc(0);
    if (this.gitSteps.has(id) && this.gitLog.length < MAX_COMMIT_LOG) {
      this.gitLog += `${message.toString('utf8')}\n`;
      this.gitCommit = [...this.gitLog.matchAll(COMMIT)].at(-1)?.[1] ?? null;
    }
    this.journal.write(id, getNumber(entry, 3) === 2 ? 'stderr' : 'stdout', message);
  }

  private readWarning(warning: ProtoField[]): void {
    const id = getString(warning, 1);
    const added: StepWarning = {
      message: this.journal.clean(getString(warning, 3)),
      detail: getAllBytes(warning, 4)
        .slice(0, MAX_WARNINGS_PER_STEP)
        .map((detail) => this.journal.clean(detail.toString('utf8'))),
      url: this.journal.clean(getString(warning, 5)) || null,
      lines: readLines(getAllBytes(warning, 7)),
    };
    const step = this.journal.getStep(id);
    if (!step) {
      this.journal.system(`Warning: ${added.message}`);
      return;
    }
    const seen = step.warnings.some((known) => JSON.stringify(known) === JSON.stringify(added));
    if (!seen && step.warnings.length < MAX_WARNINGS_PER_STEP) {
      this.save({ ...step, warnings: [...step.warnings, added] });
    }
  }
}

class ClassicOutput extends Output {
  private current: BuildStep | undefined;

  private cached = false;

  handle(event: unknown): void {
    const { stream, status, id, aux, progressDetail } = (event ?? {}) as Record<string, any>;
    if (typeof aux?.ID === 'string') {
      this.imageId = aux.ID;
    } else if (typeof stream === 'string') {
      this.readStream(stream);
    } else if (typeof status === 'string' && !Object.keys(progressDetail ?? {}).length) {
      this.journal.system(id ? `${id}: ${status}` : status, this.current?.id ?? null);
    }
  }

  private readStream(text: string): void {
    const header = CLASSIC_STEP.exec(text);
    if (header) {
      this.close(this.cached ? 'cached' : 'done');
      const [, number, total, instruction] = header;
      const now = new Date().toISOString();
      this.current = {
        ...newStep(`step-${number}`),
        ...this.stepName(`[${number}/${total}] ${instruction}`),
        state: 'running',
        startedAt: now,
      };
      this.save(this.current);
      return;
    }
    this.cached ||= text.includes('---> Using cache');
    this.journal.write(this.current?.id ?? null, 'stdout', text);
  }

  private close(state: StepState): void {
    this.cached = false;
    if (this.current) {
      this.journal.endStep(this.current.id);
      this.save({ ...this.current, state, finishedAt: new Date().toISOString() });
      this.current = undefined;
    }
  }

  override finish(failed: boolean): void {
    const done = this.cached ? 'cached' : 'done';
    this.close(failed ? 'failed' : done);
    this.journal.endStep(null);
  }
}

export function createBuildOutput(
  builder: 'buildkit' | 'classic',
  journal: BuildJournal,
  instructions: readonly Instruction[],
): BuildOutput {
  return builder === 'buildkit'
    ? new BuildKitOutput(journal, instructions)
    : new ClassicOutput(journal, instructions);
}
