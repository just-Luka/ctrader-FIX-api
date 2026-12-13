import { FixBodyLengthError, FixChecksumError, FixParseError } from '../errors.js';
import { computeChecksum, formatChecksum } from './encode.js';
import { maskFrame } from './mask.js';
import { FixMessage, type FixField } from './message.js';
import { DATA_FIELD_OF_LENGTH, SOH, Tag } from './tags.js';

const EQUALS = 0x3d;
const ZERO = 0x30;
const NINE = 0x39;

export interface DecodeOptions {
  /**
   * Check that the message starts with BeginString and BodyLength, ends with
   * CheckSum, and that both numbers are right. Defaults to true. Turn it off
   * to read the fields of a message that is known to be damaged.
   */
  verify?: boolean;
}

/** Field positions found while scanning, needed to verify BodyLength. */
interface Scan {
  fields: FixField[];
  /** Offset of the first byte after the BodyLength field. */
  bodyStart: number;
  /** Offset of the first byte of the CheckSum field. */
  trailerStart: number;
}

function scan(frame: Uint8Array): Scan {
  const fields: FixField[] = [];
  let bodyStart = -1;
  let trailerStart = -1;
  let position = 0;
  let dataTag = -1;
  let dataLength = -1;
  const text = Buffer.from(frame.buffer, frame.byteOffset, frame.byteLength);

  while (position < frame.length) {
    // Tag: digits up to '='.
    let tag = 0;
    let cursor = position;
    for (; cursor < frame.length; cursor++) {
      const byte = frame[cursor]!;
      if (byte === EQUALS) break;
      if (byte < ZERO || byte > NINE) {
        throw new FixParseError(`Tag at byte ${position} is not a number`, maskFrame(frame));
      }
      tag = tag * 10 + (byte - ZERO);
      if (tag > 99999999) {
        throw new FixParseError(`Tag at byte ${position} is too long`, maskFrame(frame));
      }
    }
    if (cursor === position || cursor >= frame.length) {
      throw new FixParseError(`Field at byte ${position} has no tag=value form`, maskFrame(frame));
    }
    const valueStart = cursor + 1;
    let valueEnd: number;
    if (tag === dataTag && dataLength >= 0) {
      // A data field: its length was announced by the field before it.
      valueEnd = valueStart + dataLength;
      if (valueEnd >= frame.length || frame[valueEnd] !== SOH) {
        throw new FixParseError(`Data tag ${tag} does not end where its length field says`, maskFrame(frame));
      }
    } else {
      valueEnd = frame.indexOf(SOH, valueStart);
      if (valueEnd === -1) {
        throw new FixParseError(`Tag ${tag} is not terminated by the field delimiter`, maskFrame(frame));
      }
    }
    if (valueEnd === valueStart) {
      throw new FixParseError(`Tag ${tag} has no value`, maskFrame(frame));
    }
    const value = text.toString('latin1', valueStart, valueEnd);
    fields.push([tag, value]);

    dataTag = -1;
    const next = DATA_FIELD_OF_LENGTH.get(tag);
    if (next !== undefined) {
      dataTag = next;
      dataLength = isAllDigits(value) && value.length <= 9 ? Number(value) : -1;
    }
    if (tag === Tag.BodyLength && fields.length === 2) bodyStart = valueEnd + 1;
    if (tag === Tag.CheckSum) trailerStart = position;
    position = valueEnd + 1;
  }
  return { fields, bodyStart, trailerStart };
}

function isAllDigits(value: string): boolean {
  if (value.length === 0) return false;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < ZERO || code > NINE) return false;
  }
  return true;
}

/**
 * Decodes one whole FIX message. The bytes are scanned field by field; values
 * are read as ISO 8859-1 and kept as strings.
 *
 * Throws `FixParseError` for a malformed field, `FixBodyLengthError` or
 * `FixChecksumError` when verification fails.
 */
export function decodeMessage(frame: Uint8Array, options: DecodeOptions = {}): FixMessage {
  const { fields, bodyStart, trailerStart } = scan(frame);
  if (options.verify !== false) {
    const begin = fields[0];
    const length = fields[1];
    const last = fields[fields.length - 1];
    if (begin === undefined || begin[0] !== Tag.BeginString) {
      throw new FixParseError('BeginString (8) must be the first field', maskFrame(frame));
    }
    if (length === undefined || length[0] !== Tag.BodyLength || !isAllDigits(length[1])) {
      throw new FixParseError('BodyLength (9) must be the second field and a number', maskFrame(frame));
    }
    if (last === undefined || last[0] !== Tag.CheckSum || fields.length < 3) {
      throw new FixParseError('CheckSum (10) must be the last field', maskFrame(frame));
    }
    if (trailerStart + last[1].length + 4 !== frame.length) {
      throw new FixParseError('CheckSum (10) appears before the end of the message', maskFrame(frame));
    }
    const declared = Number(length[1]);
    const actual = trailerStart - bodyStart;
    if (declared !== actual) {
      throw new FixBodyLengthError(declared, actual, maskFrame(frame));
    }
    const computed = formatChecksum(computeChecksum(frame, trailerStart));
    if (last[1] !== computed) {
      throw new FixChecksumError(last[1], computed, maskFrame(frame));
    }
  }
  return new FixMessage(fields);
}
