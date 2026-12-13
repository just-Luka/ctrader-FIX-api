import { SENSITIVE_TAGS, SOH } from './tags.js';

const MASK = '***';
const DEFAULT_LIMIT = 600;

function tagOfField(bytes: Uint8Array, start: number, end: number): number {
  // Reads the digits before '='. Returns -1 when the field has no numeric tag.
  let tag = 0;
  let i = start;
  for (; i < end; i++) {
    const byte = bytes[i]!;
    if (byte === 0x3d) break; // '='
    if (byte < 0x30 || byte > 0x39) return -1;
    tag = tag * 10 + (byte - 0x30);
    if (tag > 99999999) return -1;
  }
  return i > start && i < end ? tag : -1;
}

function appendByte(parts: string[], byte: number): void {
  if (byte >= 0x20 && byte < 0x7f) parts.push(String.fromCharCode(byte));
  else parts.push(`\\x${byte.toString(16).padStart(2, '0')}`);
}

/**
 * Turns raw FIX bytes into a line that is safe to log: SOH becomes `|`,
 * unprintable bytes become `\xNN`, and the value of the password field
 * (tag 554) becomes `***`. It works on any bytes, including a damaged frame,
 * because it only looks for field boundaries. Output is cut off after
 * `limit` characters.
 */
export function maskFrame(bytes: Uint8Array, limit = DEFAULT_LIMIT): string {
  const parts: string[] = [];
  let length = 0;
  let start = 0;
  while (start < bytes.length && length < limit) {
    let end = bytes.indexOf(SOH, start);
    const terminated = end !== -1;
    if (!terminated) end = bytes.length;
    const tag = tagOfField(bytes, start, end);
    const before = parts.length;
    if (tag !== -1 && SENSITIVE_TAGS.has(tag)) {
      parts.push(`${tag}=${MASK}`);
    } else {
      for (let i = start; i < end; i++) appendByte(parts, bytes[i]!);
    }
    if (terminated) parts.push('|');
    for (let i = before; i < parts.length; i++) length += parts[i]!.length;
    start = end + 1;
  }
  const text = parts.join('');
  return text.length > limit ? `${text.slice(0, limit)}...` : text;
}

/** The same masking for fields that are already parsed. */
export function maskFields(fields: ReadonlyArray<readonly [number, string]>, limit = DEFAULT_LIMIT): string {
  const parts: string[] = [];
  let length = 0;
  for (const [tag, value] of fields) {
    const text = SENSITIVE_TAGS.has(tag) ? `${tag}=${MASK}|` : `${tag}=${printable(value)}|`;
    parts.push(text);
    length += text.length;
    if (length > limit) break;
  }
  const text = parts.join('');
  return text.length > limit ? `${text.slice(0, limit)}...` : text;
}

function printable(value: string): string {
  let clean = true;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code >= 0x7f) {
      clean = false;
      break;
    }
  }
  if (clean) return value;
  const parts: string[] = [];
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0x20 && code < 0x7f) parts.push(value[i]!);
    else parts.push(`\\x${code.toString(16).padStart(2, '0')}`);
  }
  return parts.join('');
}
