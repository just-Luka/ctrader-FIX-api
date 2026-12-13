import { FixParseError } from '../errors.js';

function two(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

/**
 * Formats a time as a FIX UTCTimestamp: `YYYYMMDD-HH:MM:SS.sss`, or
 * `YYYYMMDD-HH:MM:SS` when `withMillis` is false. `time` is a Date or
 * milliseconds since the Unix epoch.
 */
export function formatUtcTimestamp(time: Date | number, withMillis = true): string {
  const date = typeof time === 'number' ? new Date(time) : time;
  if (Number.isNaN(date.getTime())) throw new FixParseError('Invalid time');
  const base =
    `${date.getUTCFullYear()}${two(date.getUTCMonth() + 1)}${two(date.getUTCDate())}-` +
    `${two(date.getUTCHours())}:${two(date.getUTCMinutes())}:${two(date.getUTCSeconds())}`;
  if (!withMillis) return base;
  return `${base}.${String(date.getUTCMilliseconds()).padStart(3, '0')}`;
}

function digitsAt(text: string, start: number, count: number): number {
  let value = 0;
  for (let i = start; i < start + count; i++) {
    const code = text.charCodeAt(i);
    if (!(code >= 0x30 && code <= 0x39)) return -1;
    value = value * 10 + (code - 0x30);
  }
  return value;
}

/**
 * Parses a FIX UTCTimestamp (`YYYYMMDD-HH:MM:SS` with optional `.sss`) into
 * milliseconds since the Unix epoch. Throws `FixParseError` for anything else.
 */
export function parseUtcTimestamp(text: string): number {
  const bad = (): never => {
    throw new FixParseError(`Not a UTC timestamp: ${JSON.stringify(String(text).slice(0, 40))}`);
  };
  if (typeof text !== 'string' || (text.length !== 17 && text.length !== 21)) bad();
  if (text[8] !== '-' || text[11] !== ':' || text[14] !== ':') bad();
  const year = digitsAt(text, 0, 4);
  const month = digitsAt(text, 4, 2);
  const day = digitsAt(text, 6, 2);
  const hour = digitsAt(text, 9, 2);
  const minute = digitsAt(text, 12, 2);
  const second = digitsAt(text, 15, 2);
  let millis = 0;
  if (text.length === 21) {
    if (text[17] !== '.') bad();
    millis = digitsAt(text, 18, 3);
  }
  if (
    year < 0 || month < 1 || month > 12 || day < 1 || day > 31 ||
    hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 60 || millis < 0
  ) {
    bad();
  }
  const time = Date.UTC(year, month - 1, day, hour, minute, second, millis);
  if (new Date(time).getUTCDate() !== day && second !== 60) bad();
  return time;
}
