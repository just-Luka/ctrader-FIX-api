import {
  FixBodyLengthError,
  FixChecksumError,
  FixGarbageError,
  FixParseError,
  type FixCodecError,
} from '../errors.js';
import { computeChecksum, formatChecksum } from './encode.js';
import { maskFrame } from './mask.js';
import { SOH } from './tags.js';

/** What the splitter found: a whole, verified frame, or a problem it recovered from. */
export type SplitResult =
  | { kind: 'frame'; frame: Buffer }
  | { kind: 'error'; error: FixCodecError };

export interface FrameSplitterOptions {
  /**
   * Largest BodyLength accepted. A larger value is treated as a wrong length
   * instead of waiting for that many bytes. Defaults to 4 MiB.
   */
  maxBodyLength?: number;
}

const START = Buffer.from('8=FIX', 'latin1');
/** A message start right after the end of a field: this cannot occur inside a value. */
const START_AFTER_FIELD = Buffer.from('\x018=FIX', 'latin1');
const ZERO = 0x30;
const NINE = 0x39;
const TRAILER_LENGTH = 7; // "10=" + three digits + SOH
const MAX_BEGIN_STRING = 16;
const MAX_LENGTH_DIGITS = 9;
const EMPTY = Buffer.alloc(0);
/** Smallest block of memory taken for pending bytes. */
const MIN_STORE = 4096;
/** A block larger than this is given back once nothing is pending. */
const KEEP_STORE = 64 * 1024;

function isDigit(byte: number | undefined): boolean {
  return byte !== undefined && byte >= ZERO && byte <= NINE;
}

/** True when `10=ddd<SOH>` starts at `offset`. */
function trailerAt(buffer: Buffer, offset: number): boolean {
  return (
    offset >= 0 &&
    offset + TRAILER_LENGTH <= buffer.length &&
    buffer[offset] === 0x31 &&
    buffer[offset + 1] === 0x30 &&
    buffer[offset + 2] === 0x3d &&
    isDigit(buffer[offset + 3]) &&
    isDigit(buffer[offset + 4]) &&
    isDigit(buffer[offset + 5]) &&
    buffer[offset + 6] === SOH
  );
}

/** True when the bytes at `offset` are the start of a message, as far as they are present. */
function startAt(buffer: Buffer, offset: number): boolean {
  if (offset + START.length > buffer.length) return false;
  for (let i = 0; i < START.length; i++) {
    if (buffer[offset + i] !== START[i]) return false;
  }
  return true;
}

/**
 * Turns a TCP byte stream into whole FIX messages.
 *
 * Feed it chunks of any size with `push`. It returns, in order, every frame
 * that is complete and every problem it met. A frame is returned only when
 * its BodyLength and CheckSum are right.
 *
 * How it keeps its place when something is wrong:
 * - Bytes before `8=FIX` are skipped and reported as `FixGarbageError`.
 * - A wrong CheckSum is reported as `FixChecksumError`; the frame's length
 *   was right, so the next frame starts where expected.
 * - A wrong BodyLength is reported as `FixBodyLengthError`. The real end is
 *   taken to be the first `<SOH>10=ddd<SOH>` after the header. When the
 *   declared length is too long, that end is accepted before the declared
 *   number of bytes arrived only if another message starts right after it.
 * - When no end is found before the next message starts (`8=FIX` right after
 *   a field delimiter), everything up to that point is dropped.
 *
 * Cost: the work done grows with the number of bytes received, however small
 * the chunks are. Pending bytes sit in one block of memory that doubles when
 * it is full, so a chunk is copied once, and a search that found nothing
 * resumes where it stopped instead of starting over. A frame that is returned
 * is a copy of its own; later input does not change it.
 */
export class FrameSplitter {
  /** Memory for the pending bytes, which are `store[head..tail)`. */
  private store: Buffer = EMPTY;
  private head = 0;
  private tail = 0;
  /** The pending bytes, as a view into `store`. Renewed whenever they change. */
  private buffer: Buffer = EMPTY;
  private readonly maxBodyLength: number;
  /** Where the search for a trailer may resume while waiting for more bytes. */
  private scanFrom = 0;
  /** The same, for the search made after a BodyLength turned out wrong. */
  private recoverFrom = 0;

  constructor(options: FrameSplitterOptions = {}) {
    this.maxBodyLength = options.maxBodyLength ?? 4 * 1024 * 1024;
  }

  /** Bytes received that are not yet part of a returned frame. */
  get pendingBytes(): number {
    return this.tail - this.head;
  }

  /** Forgets any partial frame. Call it when the connection is replaced. */
  reset(): void {
    this.store = EMPTY;
    this.buffer = EMPTY;
    this.head = 0;
    this.tail = 0;
    this.scanFrom = 0;
    this.recoverFrom = 0;
  }

  push(chunk: Uint8Array): SplitResult[] {
    const results: SplitResult[] = [];
    if (chunk.length > 0) this.append(chunk);
    while (this.buffer.length > 0 && this.next(results)) {
      // keep going while frames or errors come out
    }
    return results;
  }

  /** Adds `chunk` behind the pending bytes, making room first when there is none. */
  private append(chunk: Uint8Array): void {
    const pending = this.tail - this.head;
    const needed = pending + chunk.length;
    if (this.tail + chunk.length > this.store.length) {
      if (needed <= this.store.length >> 1) {
        // At least half of the block is bytes already handed out: move the
        // pending ones to the front.
        this.store.copyWithin(0, this.head, this.tail);
      } else {
        const larger = Buffer.allocUnsafe(Math.max(needed * 2, MIN_STORE));
        this.store.copy(larger, 0, this.head, this.tail);
        this.store = larger;
      }
      this.head = 0;
      this.tail = pending;
    }
    this.store.set(chunk, this.tail);
    this.tail += chunk.length;
    this.buffer = this.store.subarray(this.head, this.tail);
  }

  /** Handles the head of the buffer. Returns false when more bytes are needed. */
  private next(results: SplitResult[]): boolean {
    const buffer = this.buffer;

    // 1. Line up on the start of a message.
    if (!startAt(buffer, 0)) {
      const start = buffer.indexOf(START);
      if (start === -1) {
        const keep = this.partialStartLength(buffer);
        const skipped = buffer.length - keep;
        if (skipped === 0) return false;
        results.push({
          kind: 'error',
          error: new FixGarbageError(skipped, maskFrame(buffer.subarray(0, skipped))),
        });
        this.consume(skipped);
        return false;
      }
      results.push({
        kind: 'error',
        error: new FixGarbageError(start, maskFrame(buffer.subarray(0, start))),
      });
      this.consume(start);
      return true;
    }

    // 2. Read "8=...<SOH>9=<digits><SOH>".
    const firstEnd = buffer.indexOf(SOH);
    if (firstEnd === -1) {
      if (buffer.length > MAX_BEGIN_STRING) {
        return this.resync(results, new FixParseError('BeginString (8) is not terminated', maskFrame(buffer)));
      }
      return false;
    }
    if (buffer.length < firstEnd + 3) return false;
    if (buffer[firstEnd + 1] !== NINE || buffer[firstEnd + 2] !== 0x3d) {
      return this.resync(
        results,
        new FixParseError('BodyLength (9) must be the second field', maskFrame(buffer)),
      );
    }
    const digitsStart = firstEnd + 3;
    const secondEnd = buffer.indexOf(SOH, digitsStart);
    const digitsEnd = secondEnd === -1 ? buffer.length : secondEnd;
    let bodyLength = 0;
    for (let i = digitsStart; i < digitsEnd; i++) {
      const byte = buffer[i]!;
      if (!isDigit(byte) || i - digitsStart >= MAX_LENGTH_DIGITS) {
        return this.resync(results, new FixParseError('BodyLength (9) is not a number', maskFrame(buffer)));
      }
      bodyLength = bodyLength * 10 + (byte - ZERO);
    }
    if (secondEnd === -1) return false;
    if (secondEnd === digitsStart) {
      return this.resync(results, new FixParseError('BodyLength (9) has no value', maskFrame(buffer)));
    }

    const bodyStart = secondEnd + 1;
    if (bodyLength > this.maxBodyLength) {
      return this.recoverFromBadLength(results, bodyLength, bodyStart);
    }
    const end = bodyStart + bodyLength + TRAILER_LENGTH;

    // 3. Not all bytes are here yet.
    if (buffer.length < end) {
      const realEnd = this.findTrailer(bodyStart, true);
      if (realEnd !== -1) {
        // A complete message ends earlier and another one follows it, so the
        // declared length is too long.
        const actual = realEnd - TRAILER_LENGTH - bodyStart;
        results.push({
          kind: 'error',
          error: new FixBodyLengthError(bodyLength, actual, maskFrame(buffer.subarray(0, realEnd))),
        });
        this.consume(realEnd);
        return true;
      }
      return false;
    }

    // 4. The trailer must sit exactly where BodyLength says.
    const trailerStart = end - TRAILER_LENGTH;
    if (trailerAt(buffer, trailerStart) && buffer[trailerStart - 1] === SOH) {
      const frame = Buffer.from(buffer.subarray(0, end));
      const declared = frame.toString('latin1', trailerStart + 3, trailerStart + 6);
      const computed = formatChecksum(computeChecksum(frame, trailerStart));
      this.consume(end);
      if (declared === computed) {
        results.push({ kind: 'frame', frame });
      } else {
        results.push({ kind: 'error', error: new FixChecksumError(declared, computed, maskFrame(frame)) });
      }
      return true;
    }
    return this.recoverFromBadLength(results, bodyLength, bodyStart);
  }

  /** The declared length is wrong: find where the message really ends. */
  private recoverFromBadLength(results: SplitResult[], declared: number, bodyStart: number): boolean {
    const realEnd = this.findTrailer(bodyStart, false);
    const nextStart = this.buffer.indexOf(START_AFTER_FIELD, Math.max(bodyStart - 1, this.recoverFrom));
    // A trailer beyond the start of the next message belongs to that message.
    if (realEnd !== -1 && (nextStart === -1 || realEnd <= nextStart + 1)) {
      const actual = realEnd - TRAILER_LENGTH - bodyStart;
      results.push({
        kind: 'error',
        error: new FixBodyLengthError(declared, actual, maskFrame(this.buffer.subarray(0, realEnd))),
      });
      this.consume(realEnd);
      return true;
    }
    if (nextStart === -1 && this.buffer.length <= this.maxBodyLength) {
      // No end and no later message yet: the rest of this one may still
      // arrive. Neither is in what has been read, except perhaps for a
      // beginning in the last few bytes, so the next look starts there.
      this.recoverFrom = Math.max(0, this.buffer.length - TRAILER_LENGTH - 1);
      return false;
    }
    return this.resync(results, new FixBodyLengthError(declared, undefined, maskFrame(this.buffer)));
  }

  /**
   * Finds the first `<SOH>10=ddd<SOH>` at or after `from - 1` and returns the
   * offset just past it, or -1. With `needNextStart`, the trailer only counts
   * when `8=FIX` follows it directly.
   */
  private findTrailer(from: number, needNextStart: boolean): number {
    const buffer = this.buffer;
    let search = Math.max(from - 1, needNextStart ? this.scanFrom : this.recoverFrom);
    for (;;) {
      const soh = buffer.indexOf(SOH, search);
      if (soh === -1 || soh + 1 + TRAILER_LENGTH > buffer.length) {
        if (needNextStart) this.scanFrom = soh === -1 ? Math.max(buffer.length - 1, 0) : soh;
        return -1;
      }
      if (trailerAt(buffer, soh + 1)) {
        const after = soh + 1 + TRAILER_LENGTH;
        if (!needNextStart) return after;
        if (startAt(buffer, after)) return after;
        if (after + START.length > buffer.length) {
          // Cannot tell yet whether a new message follows; look again later.
          this.scanFrom = soh;
          return -1;
        }
      }
      search = soh + 1;
    }
  }

  /**
   * Reports `error` and drops the broken message at the head of the buffer:
   * everything up to the next `8=FIX` that follows a field delimiter.
   */
  private resync(results: SplitResult[], error: FixCodecError): boolean {
    results.push({ kind: 'error', error });
    const buffer = this.buffer;
    const next = buffer.indexOf(START_AFTER_FIELD);
    if (next !== -1) {
      this.consume(next + 1);
      return true;
    }
    // Keep a tail that may turn out to be the beginning of the next message.
    let keep = this.partialStartLength(buffer.subarray(1));
    if (keep > 0 && buffer[buffer.length - keep - 1] !== SOH) keep = 0;
    this.consume(buffer.length - keep);
    return false;
  }

  /** Length of the longest tail of `buffer` that could be the beginning of `8=FIX`. */
  private partialStartLength(buffer: Buffer): number {
    const max = Math.min(START.length - 1, buffer.length);
    for (let length = max; length > 0; length--) {
      let matches = true;
      for (let i = 0; i < length; i++) {
        if (buffer[buffer.length - length + i] !== START[i]) {
          matches = false;
          break;
        }
      }
      if (matches) return length;
    }
    return 0;
  }

  private consume(count: number): void {
    this.head += count;
    if (this.head >= this.tail) {
      this.head = 0;
      this.tail = 0;
      if (this.store.length > KEEP_STORE) this.store = EMPTY;
    }
    this.buffer = this.store.subarray(this.head, this.tail);
    this.scanFrom = 0;
    this.recoverFrom = 0;
  }
}
