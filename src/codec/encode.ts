import { FixParseError } from '../errors.js';
import type { FixField } from './message.js';
import { BEGIN_STRING, DATA_FIELD_OF_LENGTH, SOH, Tag } from './tags.js';

/** Sum of the bytes in `[0, end)` modulo 256: the FIX CheckSum. */
export function computeChecksum(bytes: Uint8Array, end = bytes.length): number {
  let sum = 0;
  for (let i = 0; i < end; i++) sum = (sum + bytes[i]!) & 0xff;
  return sum;
}

/** The CheckSum as the three characters that go on the wire. */
export function formatChecksum(sum: number): string {
  return String(sum).padStart(3, '0');
}

function checkValue(tag: number, value: string, isData: boolean): void {
  if (typeof value !== 'string' || value.length === 0) {
    throw new FixParseError(`Tag ${tag} has no value`);
  }
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code > 0xff) {
      throw new FixParseError(`Tag ${tag} contains a character outside ISO 8859-1`);
    }
    if (code === SOH && !isData) {
      throw new FixParseError(`Tag ${tag} contains the field delimiter`);
    }
  }
}

/**
 * Encodes a message. `fields` starts with MsgType (35) and holds every header
 * and body field in the order they should be sent; BeginString, BodyLength
 * and CheckSum are added here. Values are written as ISO 8859-1 bytes.
 */
export function encodeMessage(fields: readonly FixField[], beginString: string = BEGIN_STRING): Buffer {
  const first = fields[0];
  if (first === undefined || first[0] !== Tag.MsgType) {
    throw new FixParseError('The first field of a message to encode must be MsgType (35)');
  }
  const parts: string[] = [];
  let dataTag = -1;
  let dataLength = -1;
  for (const [tag, value] of fields) {
    if (!Number.isInteger(tag) || tag <= 0) {
      throw new FixParseError(`Invalid tag number: ${String(tag)}`);
    }
    if (tag === Tag.BeginString || tag === Tag.BodyLength || tag === Tag.CheckSum) {
      throw new FixParseError(`Tag ${tag} is written by the encoder and must not be passed in`);
    }
    const isData = tag === dataTag;
    checkValue(tag, value, isData);
    if (isData && value.length !== dataLength) {
      throw new FixParseError(`Data tag ${tag} is ${value.length} byte(s) long but its length field says ${dataLength}`);
    }
    dataTag = -1;
    const next = DATA_FIELD_OF_LENGTH.get(tag);
    if (next !== undefined) {
      dataTag = next;
      dataLength = Number(value);
    }
    parts.push(`${tag}=${value}\x01`);
  }
  const body = parts.join('');
  const head = `${Tag.BeginString}=${beginString}\x01${Tag.BodyLength}=${body.length}\x01`;
  const withoutTrailer = Buffer.from(head + body, 'latin1');
  const trailer = `${Tag.CheckSum}=${formatChecksum(computeChecksum(withoutTrailer))}\x01`;
  return Buffer.concat([withoutTrailer, Buffer.from(trailer, 'latin1')]);
}
