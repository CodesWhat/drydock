/**
 * The live side of one build or push: numbers every log line, step change and
 * status change from the build's single counter, hands them to viewers at once and
 * writes them in batches.
 */
import logger from '../log/index.js';
import * as store from '../store/image-build.js';
import { getErrorMessage } from '../util/error.js';
import { LOG_CAPS, markerText, planTrim } from './log-trim.js';
import { LineAssembler, type Redactor, splitByBytes } from './text.js';
import {
  type BuildRecord,
  type BuildStep,
  type JournalEvent,
  LIMITS,
  type LogLine,
  type LogStream,
} from './types.js';

const log = logger.child({ component: 'image-builds' });

export type JournalListener = (event: JournalEvent) => void;

export class BuildJournal {
  readonly buildId: string;

  private lastSeq: number;

  /** Newest sequence dropped from the unwritten batch. */
  private droppedSeq = 0;

  private pending: JournalEvent[] = [];

  private pendingBytes = 0;

  private pendingLines = 0;

  private readonly steps: Map<string, BuildStep>;

  private readonly assemblers = new Map<string, LineAssembler>();

  private readonly listeners = new Set<JournalListener>();

  private readonly closers = new Set<() => void>();

  private timer: NodeJS.Timeout | undefined;

  private closed = false;

  constructor(
    build: Pick<BuildRecord, 'id' | 'steps' | 'lastSeq'>,
    private readonly redactor: Redactor,
  ) {
    this.buildId = build.id;
    this.lastSeq = build.lastSeq;
    this.steps = new Map(build.steps.map((step) => [step.id, step]));
  }

  get cursor(): number {
    return this.lastSeq;
  }

  get trimmedSeq(): number {
    return this.droppedSeq;
  }

  getSteps(): BuildStep[] {
    return [...this.steps.values()];
  }

  getStep(id: string): BuildStep | undefined {
    return this.steps.get(id);
  }

  /** A value learned during the run that must not be logged either. */
  addRedaction(value: string): void {
    this.redactor.add(value);
  }

  /** Printable and redacted, for anything stored outside the log. */
  clean(text: string): string {
    return splitByBytes(this.redactor.clean(text), LIMITS.lineBytes)[0];
  }

  /** Output as it arrives, in whatever pieces. */
  write(step: string | null, stream: LogStream, chunk: Buffer | string): void {
    const known = step !== null && this.steps.has(step) ? step : null;
    const key = `${known}\u0000${stream}`;
    let assembler = this.assemblers.get(key);
    if (!assembler) {
      assembler = new LineAssembler(this.redactor);
      this.assemblers.set(key, assembler);
    }
    for (const line of assembler.push(chunk)) {
      this.appendLine(known, stream, line);
    }
  }

  /** A whole line from Drydock itself. */
  system(text: string, step: string | null = null): void {
    this.appendLine(step, 'system', this.clean(text));
  }

  /** Write out whatever a finished step had not ended with a newline. */
  endStep(step: string | null): void {
    for (const stream of ['stdout', 'stderr', 'system'] as const) {
      const key = `${step}\u0000${stream}`;
      for (const line of this.assemblers.get(key)?.end() ?? []) {
        this.appendLine(step, stream, line);
      }
      this.assemblers.delete(key);
    }
  }

  /** Record a step's latest state. Steps past the limit are not listed. */
  setStep(step: BuildStep): void {
    const known = this.steps.get(step.id);
    if (!known && this.steps.size >= LIMITS.steps) {
      return;
    }
    const data = JSON.stringify(step);
    if (known && JSON.stringify(known) === data) {
      return;
    }
    this.steps.set(step.id, step);
    this.append({ kind: 'step', step: step.id, stream: null, text: null, data });
  }

  status(data: object): void {
    this.append({
      kind: 'status',
      step: null,
      stream: null,
      text: null,
      data: JSON.stringify(data),
    });
  }

  private appendLine(step: string | null, stream: LogStream, text: string): void {
    this.append({ kind: 'log', step, stream, text, data: null });
  }

  private append(event: Omit<JournalEvent, 'seq' | 'at'>): void {
    if (this.closed) {
      return;
    }
    this.lastSeq += 1;
    const stored: JournalEvent = { seq: this.lastSeq, at: new Date().toISOString(), ...event };
    this.pending.push(stored);
    if (stored.kind === 'log') {
      this.pendingLines += 1;
      this.pendingBytes += Buffer.byteLength(stored.text as string);
      this.bound();
    }
    for (const listener of this.listeners) {
      listener(stored);
    }
    this.timer ??= setTimeout(() => this.flush(), LIMITS.flushMs);
  }

  /** Keep the unwritten batch under the same caps as the stored log. */
  private bound(): void {
    if (this.pendingLines <= LOG_CAPS.lines && this.pendingBytes <= LOG_CAPS.bytes) {
      return;
    }
    const lines = this.pending.filter((event) => event.kind === 'log');
    const plan = planTrim(
      lines.map((event) => ({
        seq: event.seq,
        step: event.step,
        bytes: Buffer.byteLength(event.text as string),
        omitted: event.data === null ? 0 : (JSON.parse(event.data).omitted as number),
      })),
      new Map(this.getSteps().map((step) => [step.id, step.state])),
    ) as NonNullable<ReturnType<typeof planTrim>>;
    const removed = new Set(plan.remove);
    const markers = new Map(plan.markers.map((marker) => [marker.seq, marker.omitted]));
    this.droppedSeq = Math.max(this.droppedSeq, ...plan.remove, ...markers.keys());
    this.pending = this.pending.filter((event) => !removed.has(event.seq));
    this.pendingLines = 0;
    this.pendingBytes = 0;
    for (const event of this.pending) {
      const omitted = markers.get(event.seq);
      if (omitted !== undefined) {
        event.stream = 'system';
        event.text = markerText(omitted);
        event.data = JSON.stringify({ omitted });
      }
      if (event.kind === 'log') {
        this.pendingLines += 1;
        this.pendingBytes += Buffer.byteLength(event.text as string);
      }
    }
  }

  /** Events not yet written, newer than `seq`. */
  pendingAfter(seq: number): JournalEvent[] {
    return this.pending.filter((event) => event.seq > seq);
  }

  pendingLogLines(): LogLine[] {
    return this.pending.filter((event) => event.kind === 'log').map(store.eventToLogLine);
  }

  subscribe(listener: JournalListener, onClose: () => void = () => undefined): () => void {
    this.listeners.add(listener);
    this.closers.add(onClose);
    return () => {
      this.listeners.delete(listener);
      this.closers.delete(onClose);
    };
  }

  flush(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.pending.length === 0) {
      return;
    }
    const events = this.pending;
    this.pending = [];
    this.pendingLines = 0;
    this.pendingBytes = 0;
    try {
      store.appendEvents(this.buildId, events, this.getSteps(), this.lastSeq);
      if (this.droppedSeq > 0) {
        store.markTrimmed(this.buildId, this.droppedSeq);
      }
    } catch (error: unknown) {
      log.warn(`Could not write the log of build ${this.buildId} (${getErrorMessage(error)})`);
    }
  }

  close(): void {
    for (const key of [...this.assemblers.keys()]) {
      const step = key.slice(0, key.indexOf('\u0000'));
      this.endStep(step === 'null' ? null : step);
    }
    this.flush();
    this.closed = true;
    this.listeners.clear();
    const closers = [...this.closers];
    this.closers.clear();
    for (const closer of closers) {
      closer();
    }
  }
}
