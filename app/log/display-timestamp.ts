import type { LogEntry } from './buffer.js';

export const TEXT_LOG_TIMESTAMP_TRANSLATE_TIME = 'SYS:HH:MM:ss.l';

function pad(value: number, length = 2): string {
  return `${value}`.padStart(length, '0');
}

function formatDate(date: Date): string {
  return `[${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}]`;
}

export function formatLogDisplayTimestamp(timestamp: number | string | undefined | null): string {
  if (typeof timestamp === 'number') {
    // Stryker disable next-line ConditionalExpression,BlockStatement: a non-finite number makes `new Date(timestamp)` invalid, and the `Number.isNaN(date.getTime())` check below returns the same '-'.
    if (!Number.isFinite(timestamp)) {
      return '-';
    }

    const date = new Date(timestamp);
    if (Number.isNaN(date.getTime())) {
      return '-';
    }
    return formatDate(date);
  }

  if (typeof timestamp === 'string') {
    const trimmed = timestamp.trim();
    if (trimmed.length === 0) {
      return '-';
    }

    const parsedTimestamp = Date.parse(trimmed);
    if (Number.isNaN(parsedTimestamp)) {
      return trimmed;
    }
    return formatDate(new Date(parsedTimestamp));
  }

  return '-';
}

export interface DisplayLogEntry extends LogEntry {
  displayTimestamp: string;
}

export function toDisplayLogEntry(entry: LogEntry): DisplayLogEntry {
  return {
    ...entry,
    displayTimestamp: formatLogDisplayTimestamp(entry.timestamp),
  };
}
