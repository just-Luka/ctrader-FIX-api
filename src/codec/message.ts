import { FixFieldError, FixParseError } from '../errors.js';
import { maskFields } from './mask.js';
import { Tag, type GroupSpec } from './tags.js';

/** One tag=value pair. The value is always the exact string on the wire. */
export type FixField = readonly [tag: number, value: string];

/** One entry of a repeating group: its fields by tag. */
export type GroupEntry = ReadonlyMap<number, string>;

function isDigits(text: string, from: number): boolean {
  if (text.length <= from) return false;
  for (let i = from; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x30 || code > 0x39) return false;
  }
  return true;
}

/**
 * A FIX message as an ordered list of fields. Values stay strings; nothing is
 * converted until a caller asks for it, so prices and quantities are never
 * pushed through binary floating point by this class.
 */
export class FixMessage {
  /** Every field in wire order, including BeginString, BodyLength and CheckSum when decoded. */
  readonly fields: readonly FixField[];

  constructor(fields: readonly FixField[]) {
    this.fields = fields;
  }

  /** MsgType (35), or an empty string when it is missing. */
  get msgType(): string {
    return this.get(Tag.MsgType) ?? '';
  }

  /** MsgSeqNum (34), or undefined when it is missing or not a number. */
  get seqNum(): number | undefined {
    const value = this.get(Tag.MsgSeqNum);
    return value !== undefined && isDigits(value, 0) ? Number(value) : undefined;
  }

  /** The value of the first field with this tag. */
  get(tag: number): string | undefined {
    for (const field of this.fields) {
      if (field[0] === tag) return field[1];
    }
    return undefined;
  }

  /** The values of every field with this tag, in wire order. */
  getAll(tag: number): string[] {
    const values: string[] = [];
    for (const field of this.fields) {
      if (field[0] === tag) values.push(field[1]);
    }
    return values;
  }

  has(tag: number): boolean {
    return this.get(tag) !== undefined;
  }

  /** Like `get`, but throws `FixFieldError` when the tag is missing. */
  require(tag: number): string {
    const value = this.get(tag);
    if (value === undefined) {
      throw new FixFieldError(tag, `Required tag ${tag} is missing in message type ${this.msgType || '?'}`);
    }
    return value;
  }

  /** Reads an integer field. Throws `FixFieldError` when the value is not an integer. */
  getInt(tag: number): number | undefined {
    const value = this.get(tag);
    if (value === undefined) return undefined;
    const negative = value.startsWith('-');
    if (!isDigits(value, negative ? 1 : 0) || value.length > 16) {
      throw new FixFieldError(tag, `Tag ${tag} is not an integer: ${JSON.stringify(value.slice(0, 40))}`);
    }
    return Number(value);
  }

  /** Reads a FIX Boolean: `Y` is true, `N` is false, anything else undefined. */
  getBool(tag: number): boolean | undefined {
    const value = this.get(tag);
    if (value === 'Y') return true;
    if (value === 'N') return false;
    return undefined;
  }

  /**
   * Reads a repeating group. Entries start at each occurrence of `spec.first`
   * after the count tag and run until a tag that is not a member. Throws
   * `FixParseError` when the number of entries differs from the count field
   * or when a tag repeats inside one entry.
   */
  group(spec: GroupSpec): GroupEntry[] {
    const fields = this.fields;
    let index = -1;
    for (let i = 0; i < fields.length; i++) {
      if (fields[i]![0] === spec.count) {
        index = i;
        break;
      }
    }
    if (index === -1) return [];
    const declaredText = fields[index]![1];
    if (!isDigits(declaredText, 0) || declaredText.length > 9) {
      throw new FixParseError(`Group count in tag ${spec.count} is not a number`);
    }
    const declared = Number(declaredText);
    const entries: Map<number, string>[] = [];
    let current: Map<number, string> | undefined;
    for (let i = index + 1; i < fields.length; i++) {
      const [tag, value] = fields[i]!;
      if (tag === spec.first) {
        current = new Map([[tag, value]]);
        entries.push(current);
      } else if (current !== undefined && spec.members.includes(tag)) {
        if (current.has(tag)) {
          throw new FixParseError(
            `Tag ${tag} repeats inside one entry of the group counted by tag ${spec.count}`,
          );
        }
        current.set(tag, value);
      } else {
        break;
      }
    }
    if (entries.length !== declared) {
      throw new FixParseError(
        `Tag ${spec.count} announces ${declared} group entries but ${entries.length} were found`,
      );
    }
    return entries;
  }

  /** The message as one readable line: `|` for SOH, the password masked. */
  toString(): string {
    return maskFields(this.fields, Number.MAX_SAFE_INTEGER);
  }

  /** Keeps the password out of `JSON.stringify` output. */
  toJSON(): string {
    return this.toString();
  }

  /** Keeps the password out of `console.log` and `util.inspect` output. */
  [Symbol.for('nodejs.util.inspect.custom')](): string {
    return `FixMessage(${this.toString()})`;
  }
}

/** Builds the flat fields of a repeating group: the count, then each entry in order. */
export function groupFields(countTag: number, entries: ReadonlyArray<readonly FixField[]>): FixField[] {
  const fields: FixField[] = [[countTag, String(entries.length)]];
  for (const entry of entries) fields.push(...entry);
  return fields;
}
