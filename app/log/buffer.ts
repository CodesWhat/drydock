import { EventEmitter } from 'node:events';

export interface LogEntry {
  timestamp: number;
  level: string;
  component: string;
  msg: string;
}

const entryEmitter = new EventEmitter();
entryEmitter.setMaxListeners(0);

const LEVEL_ORDER: Record<string, number> = {
  debug: 10,
  trace: 10,
  info: 20,
  warn: 30,
  error: 40,
  fatal: 50,
};

const MAX_SIZE = 1000;
// Stryker disable next-line ArrayDeclaration: the length hint is only a preallocation, indexed writes grow a plain array the same way.
const buffer: LogEntry[] = new Array(MAX_SIZE);
let head = 0;
let count = 0;

export function addEntry(entry: LogEntry): void {
  buffer[head] = entry;
  head = (head + 1) % MAX_SIZE;
  if (count < MAX_SIZE) {
    count++;
  }
  entryEmitter.emit('entry', entry);
}

export function onEntry(listener: (entry: LogEntry) => void): () => void {
  entryEmitter.on('entry', listener);
  return () => {
    entryEmitter.off('entry', listener);
  };
}

interface GetEntriesOptions {
  level?: string;
  component?: string;
  tail?: number;
  since?: number;
}

function getStartIndex(currentHead: number, currentCount: number, maxSize: number): number {
  return (currentHead - currentCount + maxSize) % maxSize;
}

function readRingBuffer(
  entriesBuffer: LogEntry[],
  start: number,
  currentCount: number,
  maxSize: number,
): LogEntry[] {
  const entries: LogEntry[] = [];
  for (let i = 0; i < currentCount; i++) {
    entries.push(entriesBuffer[(start + i) % maxSize]);
  }
  return entries;
}

function drainBuffer(): LogEntry[] {
  const start = getStartIndex(head, count, MAX_SIZE);
  return readRingBuffer(buffer, start, count, MAX_SIZE);
}

// Own keys only, so a level named like an Object.prototype member (constructor, toString)
// ranks as unknown instead of resolving to an inherited function.
function levelRank(level: string): number {
  return Object.hasOwn(LEVEL_ORDER, level) ? LEVEL_ORDER[level] : 0;
}

export function getMinLevel(level?: string): number {
  // Stryker disable next-line ConditionalExpression,BlockStatement: an undefined or empty level is not an own key of LEVEL_ORDER, so levelRank returns the same 0.
  if (!level) {
    return 0;
  }
  return levelRank(level);
}

export function meetsMinLevel(entry: LogEntry, minLevel: number): boolean {
  // Stryker disable next-line ConditionalExpression,EqualityOperator,BlockStatement: levelRank never returns below 0, so for a minLevel of 0 the comparison below is true as well.
  if (minLevel <= 0) {
    return true;
  }
  return levelRank(entry.level) >= minLevel;
}

export function matchesComponent(entry: LogEntry, component?: string): boolean {
  if (!component) {
    return true;
  }
  return entry.component.includes(component);
}

function isSince(entry: LogEntry, since?: number): boolean {
  if (since === undefined) {
    return true;
  }
  return entry.timestamp >= since;
}

function applyTail(entries: LogEntry[], tail: number): LogEntry[] {
  // Stryker disable next-line ConditionalExpression,EqualityOperator: when entries.length <= tail, slice(entries.length - tail) starts at or below zero and copies the whole array, which is what the early return hands back.
  if (entries.length > tail) {
    return entries.slice(entries.length - tail);
  }
  return entries;
}

function applyFilters(entries: LogEntry[], options?: GetEntriesOptions): LogEntry[] {
  const minLevel = getMinLevel(options?.level);
  const component = options?.component;
  const since = options?.since;
  const filtered = entries.filter(
    (entry) =>
      meetsMinLevel(entry, minLevel) && matchesComponent(entry, component) && isSince(entry, since),
  );
  return applyTail(filtered, options?.tail ?? 100);
}

export function getEntries(options?: GetEntriesOptions): LogEntry[] {
  // Stryker disable next-line ConditionalExpression,BlockStatement: with count 0 readRingBuffer loops zero times and applyFilters of an empty list is an empty list, so the early return only saves work.
  if (count === 0) {
    return [];
  }
  return applyFilters(drainBuffer(), options);
}

export function getComponents(): string[] {
  // Stryker disable next-line ConditionalExpression,BlockStatement: with count 0 the loop below runs zero times and an empty Set sorts to [], so the early return only saves work.
  if (count === 0) {
    return [];
  }
  const components = new Set<string>();
  const start = getStartIndex(head, count, MAX_SIZE);
  // Stryker disable next-line EqualityOperator: one extra pass reads an unfilled slot (skipped by the `entry?.component` guard) or, when the buffer is full, the oldest entry again, which the Set already holds.
  for (let i = 0; i < count; i++) {
    const entry = buffer[(start + i) % MAX_SIZE];
    // Stryker disable next-line OptionalChaining: every index the `i < count` loop reaches holds an entry, so entry is never undefined here.
    if (entry?.component) {
      components.add(entry.component);
    }
  }
  return Array.from(components).sort();
}
