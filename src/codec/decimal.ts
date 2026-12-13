import { FixParseError } from '../errors.js';

/**
 * Prices and quantities travel as decimal text and stay text in this package.
 * These helpers are the only places where such text becomes a number, and
 * each one has to be called on purpose.
 */

interface Parts {
  negative: boolean;
  /** Integer digits without leading zeros (at least "0"). */
  whole: string;
  /** Fraction digits without trailing zeros (may be empty). */
  fraction: string;
}

function parts(text: string): Parts | undefined {
  let i = 0;
  let negative = false;
  if (text[0] === '-' || text[0] === '+') {
    negative = text[0] === '-';
    i = 1;
  }
  const wholeStart = i;
  while (i < text.length && text.charCodeAt(i) >= 0x30 && text.charCodeAt(i) <= 0x39) i++;
  const wholeDigits = text.slice(wholeStart, i);
  let fractionDigits = '';
  if (text[i] === '.') {
    i++;
    const fractionStart = i;
    while (i < text.length && text.charCodeAt(i) >= 0x30 && text.charCodeAt(i) <= 0x39) i++;
    fractionDigits = text.slice(fractionStart, i);
  }
  if (i !== text.length || (wholeDigits.length === 0 && fractionDigits.length === 0)) return undefined;
  let lead = 0;
  while (lead < wholeDigits.length - 1 && wholeDigits[lead] === '0') lead++;
  let tail = fractionDigits.length;
  while (tail > 0 && fractionDigits[tail - 1] === '0') tail--;
  const whole = wholeDigits.slice(lead) || '0';
  const fraction = fractionDigits.slice(0, tail);
  if (whole === '0' && fraction === '') negative = false;
  return { negative, whole, fraction };
}

function mustParse(text: string): Parts {
  const parsed = typeof text === 'string' ? parts(text) : undefined;
  if (parsed === undefined) {
    throw new FixParseError(`Not a decimal number: ${JSON.stringify(String(text).slice(0, 40))}`);
  }
  return parsed;
}

/** True when `text` is plain decimal notation: digits with an optional sign and point. */
export function isDecimal(text: string): boolean {
  return typeof text === 'string' && parts(text) !== undefined;
}

/**
 * Converts decimal text to a JavaScript number. This is the lossy step: a
 * binary float cannot hold most decimal fractions exactly. Use it for display
 * or rough arithmetic, and `decimalToScaled` when the digits matter.
 */
export function decimalToNumber(text: string): number {
  const { negative, whole, fraction } = mustParse(text);
  const value = Number(fraction ? `${whole}.${fraction}` : whole);
  return negative ? -value : value;
}

/**
 * Converts decimal text to an exact integer scaled by 10^`scale`:
 * `decimalToScaled('1.06625', 5)` is `106625n`. Throws when the text has more
 * fraction digits than `scale`, so nothing is rounded away.
 */
export function decimalToScaled(text: string, scale: number): bigint {
  if (!Number.isInteger(scale) || scale < 0 || scale > 30) {
    throw new FixParseError(`Invalid scale: ${String(scale)}`);
  }
  const { negative, whole, fraction } = mustParse(text);
  if (fraction.length > scale) {
    throw new FixParseError(`${text} has more than ${scale} fraction digit(s)`);
  }
  const value = BigInt(whole + fraction.padEnd(scale, '0'));
  return negative ? -value : value;
}

/**
 * The reverse of `decimalToScaled`: `scaledToDecimal(106625n, 5)` is
 * `'1.06625'`. Trailing fraction zeros are dropped unless `keepZeros` is set.
 */
export function scaledToDecimal(value: bigint, scale: number, keepZeros = false): string {
  if (!Number.isInteger(scale) || scale < 0 || scale > 30) {
    throw new FixParseError(`Invalid scale: ${String(scale)}`);
  }
  const negative = value < 0n;
  const digits = (negative ? -value : value).toString().padStart(scale + 1, '0');
  const whole = digits.slice(0, digits.length - scale);
  let fraction = digits.slice(digits.length - scale);
  if (!keepZeros) {
    let tail = fraction.length;
    while (tail > 0 && fraction[tail - 1] === '0') tail--;
    fraction = fraction.slice(0, tail);
  }
  const text = fraction ? `${whole}.${fraction}` : whole;
  return negative && value !== 0n ? `-${text}` : text;
}

/** Compares two decimal texts exactly. Returns -1, 0 or 1. */
export function compareDecimals(a: string, b: string): -1 | 0 | 1 {
  const left = mustParse(a);
  const right = mustParse(b);
  if (left.negative !== right.negative) return left.negative ? -1 : 1;
  const sign = left.negative ? -1 : 1;
  let result = 0;
  if (left.whole.length !== right.whole.length) {
    result = left.whole.length < right.whole.length ? -1 : 1;
  } else if (left.whole !== right.whole) {
    result = left.whole < right.whole ? -1 : 1;
  } else {
    const width = Math.max(left.fraction.length, right.fraction.length);
    const leftFraction = left.fraction.padEnd(width, '0');
    const rightFraction = right.fraction.padEnd(width, '0');
    if (leftFraction !== rightFraction) result = leftFraction < rightFraction ? -1 : 1;
  }
  return (result * sign) as -1 | 0 | 1;
}

/** A price or quantity given by a caller: decimal text (preferred), a number or a bigint. */
export type DecimalInput = string | number | bigint;

/**
 * Turns caller input into the decimal text that goes on the wire.
 *
 * - A string must already be plain decimal notation and is sent as it is.
 * - A bigint is written as an integer.
 * - A number is written with the shortest digits that read back as the same
 *   float (what `String(n)` prints), with exponent notation expanded. Pass a
 *   string when you need to control the exact digits.
 */
export function toDecimalString(input: DecimalInput): string {
  if (typeof input === 'string') {
    mustParse(input);
    return input;
  }
  if (typeof input === 'bigint') return input.toString();
  if (typeof input !== 'number' || !Number.isFinite(input)) {
    throw new FixParseError(`Not a finite number: ${String(input)}`);
  }
  const text = String(input);
  const exponentAt = text.indexOf('e');
  if (exponentAt === -1) return text;
  // Expand exponent notation such as 1e-7 or 1.5e+21 by moving the point.
  const mantissa = text.slice(0, exponentAt);
  const exponent = Number(text.slice(exponentAt + 1));
  const negative = mantissa.startsWith('-');
  const unsigned = negative ? mantissa.slice(1) : mantissa;
  const pointAt = unsigned.indexOf('.');
  const digits = pointAt === -1 ? unsigned : unsigned.slice(0, pointAt) + unsigned.slice(pointAt + 1);
  const pointPosition = (pointAt === -1 ? unsigned.length : pointAt) + exponent;
  let expanded: string;
  if (pointPosition <= 0) expanded = `0.${'0'.repeat(-pointPosition)}${digits}`;
  else if (pointPosition >= digits.length) expanded = digits + '0'.repeat(pointPosition - digits.length);
  else expanded = `${digits.slice(0, pointPosition)}.${digits.slice(pointPosition)}`;
  return negative ? `-${expanded}` : expanded;
}
