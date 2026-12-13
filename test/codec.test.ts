import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import {
  FixMessage,
  Groups,
  Tag,
  compareDecimals,
  computeChecksum,
  decimalToNumber,
  decimalToScaled,
  decodeMessage,
  encodeMessage,
  formatChecksum,
  formatUtcTimestamp,
  groupFields,
  isDecimal,
  maskFields,
  maskFrame,
  parseUtcTimestamp,
  peekHeader,
  scaledToDecimal,
  toDecimalString,
  type FixField,
} from '../src/codec/index.js';
import {
  FixBodyLengthError,
  FixChecksumError,
  FixFieldError,
  FixParseError,
} from '../src/errors.js';
import { rawFrame, wire } from './helpers.js';

const HEARTBEAT: FixField[] = [
  [35, '0'],
  [49, 'demo.sim.1001'],
  [56, 'CSERVER'],
  [34, '7'],
  [52, '20260101-10:00:00.000'],
  [57, 'QUOTE'],
  [50, 'QUOTE'],
];

describe('encodeMessage', () => {
  // The expected BodyLength (81) and CheckSum (071) below were worked out
  // outside this package, by summing the bytes independently.
  it('writes BeginString, BodyLength and CheckSum around the fields', () => {
    const bytes = encodeMessage(HEARTBEAT);
    const text = bytes.toString('latin1').replaceAll('\x01', '|');
    expect(text).toBe(
      '8=FIX.4.4|9=81|35=0|49=demo.sim.1001|56=CSERVER|34=7|52=20260101-10:00:00.000|57=QUOTE|50=QUOTE|10=071|',
    );
  });

  it('counts BodyLength from after tag 9 up to and including the delimiter before tag 10', () => {
    const bytes = encodeMessage(HEARTBEAT);
    const text = bytes.toString('latin1');
    const bodyStart = text.indexOf('\x01', text.indexOf('\x019=') + 1) + 1;
    const trailerStart = text.lastIndexOf('10=');
    expect(trailerStart - bodyStart).toBe(81);
  });

  it('computes the checksum as the byte sum modulo 256, three digits', () => {
    expect(formatChecksum(computeChecksum(Buffer.from('ABC')))).toBe('198');
    expect(formatChecksum(computeChecksum(Buffer.alloc(256, 1)))).toBe('000');
    expect(formatChecksum(7)).toBe('007');
  });

  it('refuses a message that does not start with MsgType', () => {
    expect(() => encodeMessage([[49, 'x']])).toThrow(FixParseError);
    expect(() => encodeMessage([])).toThrow(/MsgType/);
  });

  it('refuses the tags it writes itself', () => {
    for (const tag of [8, 9, 10]) {
      expect(() => encodeMessage([[35, '0'], [tag, '1']])).toThrow(/written by the encoder/);
    }
  });

  it('refuses empty values, the delimiter inside a value and characters beyond ISO 8859-1', () => {
    expect(() => encodeMessage([[35, '0'], [58, '']])).toThrow(/no value/);
    expect(() => encodeMessage([[35, '0'], [58, 'a\x01b']])).toThrow(/delimiter/);
    expect(() => encodeMessage([[35, '0'], [58, 'price €']])).toThrow(/ISO 8859-1/);
    expect(() => encodeMessage([[35, '0'], [0, 'x']])).toThrow(/Invalid tag/);
  });

  it('writes a data field with the delimiter inside when its length field precedes it', () => {
    const fields: FixField[] = [[35, '3'], [45, '2'], [354, '3'], [355, 'a\x01b'], [58, 'after']];
    const decoded = decodeMessage(encodeMessage(fields));
    expect(decoded.get(355)).toBe('a\x01b');
    expect(decoded.get(58)).toBe('after');
    expect(() => encodeMessage([[35, '3'], [354, '5'], [355, 'a\x01b']])).toThrow(/length field/);
  });
});

describe('decodeMessage', () => {
  it('round-trips what encodeMessage wrote', () => {
    const decoded = decodeMessage(encodeMessage(HEARTBEAT));
    expect(decoded.fields.slice(2, -1)).toEqual(HEARTBEAT);
    expect(decoded.get(8)).toBe('FIX.4.4');
    expect(decoded.msgType).toBe('0');
    expect(decoded.seqNum).toBe(7);
  });

  it('keeps values as the exact strings on the wire', () => {
    const decoded = decodeMessage(encodeMessage([[35, '8'], [44, '1.10'], [38, '0100.50'], [6, '0.1']]));
    expect(decoded.get(44)).toBe('1.10');
    expect(decoded.get(38)).toBe('0100.50');
    expect(decoded.get(6)).toBe('0.1');
  });

  it('reports a wrong CheckSum with both values', () => {
    const bytes = encodeMessage(HEARTBEAT);
    bytes[bytes.length - 2] = bytes[bytes.length - 2] === 0x39 ? 0x30 : bytes[bytes.length - 2]! + 1;
    const error = (() => {
      try {
        decodeMessage(bytes);
      } catch (e) {
        return e;
      }
    })();
    expect(error).toBeInstanceOf(FixChecksumError);
    expect((error as FixChecksumError).computed).toBe('071');
    expect((error as FixChecksumError).declared).toBe('072');
  });

  it('reports a wrong BodyLength with both values', () => {
    const good = encodeMessage(HEARTBEAT).toString('latin1');
    const bad = Buffer.from(good.replace('9=81', '9=82'), 'latin1');
    const error = (() => {
      try {
        decodeMessage(bad);
      } catch (e) {
        return e;
      }
    })();
    expect(error).toBeInstanceOf(FixBodyLengthError);
    expect((error as FixBodyLengthError).declared).toBe(82);
    expect((error as FixBodyLengthError).actual).toBe(81);
  });

  it('reads a damaged message when verification is turned off', () => {
    const bad = Buffer.from(encodeMessage(HEARTBEAT).toString('latin1').replace('9=81', '9=82'), 'latin1');
    expect(decodeMessage(bad, { verify: false }).get(49)).toBe('demo.sim.1001');
  });

  it.each([
    ['a tag that is not a number', '8=FIX.4.4|9=5|3x=0|10=000|', /not a number/],
    ['a field without "="', '8=FIX.4.4|9=5|35|10=000|', /not a number|tag=value/],
    ['a missing final delimiter', '8=FIX.4.4|9=5|35=0|10=000', /not terminated/],
    ['BodyLength out of place', '8=FIX.4.4|35=0|9=5|10=000|', /BodyLength/],
    ['BeginString out of place', '9=5|8=FIX.4.4|35=0|10=000|', /BeginString/],
    ['no CheckSum at the end', '8=FIX.4.4|9=5|35=0|58=x|', /CheckSum/],
  ])('rejects %s', (_name, text, pattern) => {
    const bytes = Buffer.from(text.replaceAll('|', '\x01'), 'latin1');
    expect(() => decodeMessage(bytes)).toThrow(FixParseError);
    expect(() => decodeMessage(bytes)).toThrow(pattern);
  });
});

describe('messages a peer may send that the encoder would not write', () => {
  it('reads a field with an empty value as an empty string', () => {
    const message = decodeMessage(rawFrame(['35=8', '34=7', '11=abc', '58=', '37=1']));
    expect(message.has(58)).toBe(true);
    expect(message.get(58)).toBe('');
    expect(message.get(37)).toBe('1');
    expect(message.seqNum).toBe(7);
    // Writing one is still refused.
    expect(() => encodeMessage([[35, '8'], [58, '']])).toThrow(FixParseError);
  });

  it('says which session reject reason fits a field it cannot read', () => {
    const cases: Array<[string[], string]> = [
      [['35=8', '34=7', '5x=1'], '0'],
      [['35=8', '34=7', '=1'], '0'],
      [['35=8', '34=7', '93=3', '89=toolong'], '6'],
    ];
    for (const [parts, reason] of cases) {
      let thrown: unknown;
      try {
        decodeMessage(rawFrame(parts));
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(FixParseError);
      expect((thrown as FixParseError).sessionRejectReason).toBe(reason);
    }
  });

  it('finds MsgType, MsgSeqNum and PossDupFlag in a message that does not decode', () => {
    const broken = rawFrame(['35=8', '34=12', '49=CSERVER', '43=Y', '5x=1']);
    expect(() => decodeMessage(broken)).toThrow(FixParseError);
    expect(peekHeader(broken)).toEqual({ msgType: '8', seqNum: 12, possDup: true });
    expect(peekHeader(rawFrame(['35=AP', '34=3', '=1']))).toEqual({ msgType: 'AP', seqNum: 3, possDup: false });
    // Nothing usable: no sequence number, or one that is not a number.
    expect(peekHeader(rawFrame(['35=8', '5x=1']))).toEqual({ msgType: '8', possDup: false });
    expect(peekHeader(rawFrame(['35=8', '34=1a', '5x=1']))).toEqual({ msgType: '8', possDup: false });
    expect(peekHeader(Buffer.from('noise'))).toEqual({ possDup: false });
    // A "34=" inside a value is not the header field.
    expect(peekHeader(rawFrame(['35=8', '58=x34=9', '34=4', '5x=1'])).seqNum).toBe(4);
  });
});

describe('FixMessage', () => {
  const message = new FixMessage([
    [35, 'W'],
    [34, '12'],
    [55, '1'],
    [268, '2'],
    [269, '0'],
    [270, '1.06625'],
    [269, '1'],
    [270, '1.0663'],
    [141, 'Y'],
  ]);

  it('reads single fields', () => {
    expect(message.get(55)).toBe('1');
    expect(message.get(999)).toBeUndefined();
    expect(message.has(55)).toBe(true);
    expect(message.getAll(269)).toEqual(['0', '1']);
    expect(message.getInt(268)).toBe(2);
    expect(message.getBool(141)).toBe(true);
    expect(message.getBool(55)).toBeUndefined();
  });

  it('throws a typed error for a missing required tag or a non-integer', () => {
    expect(() => message.require(11)).toThrow(FixFieldError);
    expect(() => message.getInt(270)).toThrow(FixFieldError);
    expect(new FixMessage([[34, 'abc']]).seqNum).toBeUndefined();
  });

  it('reads a repeating group into entries', () => {
    const entries = message.group(Groups.SnapshotEntries);
    expect(entries).toHaveLength(2);
    expect(entries[0]!.get(Tag.MDEntryType)).toBe('0');
    expect(entries[0]!.get(Tag.MDEntryPx)).toBe('1.06625');
    expect(entries[1]!.get(Tag.MDEntryPx)).toBe('1.0663');
  });

  it('returns no entries when the count tag is absent', () => {
    expect(new FixMessage([[35, 'y']]).group(Groups.Securities)).toEqual([]);
  });

  it('rejects a group whose count does not match its entries', () => {
    const short = new FixMessage([[35, 'W'], [268, '3'], [269, '0'], [270, '1'], [269, '1'], [270, '2']]);
    expect(() => short.group(Groups.SnapshotEntries)).toThrow(/announces 3 group entries but 2/);
    const none = new FixMessage([[35, 'W'], [268, '1'], [10, '000']]);
    expect(() => none.group(Groups.SnapshotEntries)).toThrow(FixParseError);
  });

  it('rejects a tag that repeats inside one entry', () => {
    const twice = new FixMessage([[35, 'W'], [268, '1'], [269, '0'], [270, '1'], [270, '2']]);
    expect(() => twice.group(Groups.SnapshotEntries)).toThrow(/repeats inside one entry/);
  });

  it('stops a group at the first tag that is not a member', () => {
    const list = new FixMessage([[35, 'y'], [146, '2'], [55, '1'], [1007, 'EURUSD'], [1008, '5'], [55, '2'], [1007, 'GBPUSD'], [10, '000']]);
    const entries = list.group(Groups.Securities);
    expect(entries.map(entry => entry.get(1007))).toEqual(['EURUSD', 'GBPUSD']);
    expect(entries[1]!.get(1008)).toBeUndefined();
  });

  it('builds group fields in order', () => {
    expect(groupFields(267, [[[269, '0']], [[269, '1']]])).toEqual([[267, '2'], [269, '0'], [269, '1']]);
  });
});

describe('masking', () => {
  const logon: FixField[] = [[35, 'A'], [49, 'demo.sim.1001'], [98, '0'], [108, '30'], [553, '1001'], [554, 'hunter2!'], [141, 'Y']];

  it('hides the password in raw frames', () => {
    const line = maskFrame(encodeMessage(logon));
    expect(line).toContain('554=***|');
    expect(line).not.toContain('hunter2');
    expect(line).toContain('553=1001|');
  });

  it('hides the password in a damaged frame and when it is the first or an unterminated field', () => {
    expect(maskFrame(Buffer.from('554=hunter2!\x01junk'))).toBe('554=***|junk');
    expect(maskFrame(Buffer.from('xx\x01554=hunter2!'))).toBe('xx|554=***');
  });

  it('hides the password in toString, JSON and inspect output of a message', () => {
    const message = decodeMessage(encodeMessage(logon));
    for (const text of [message.toString(), JSON.stringify(message), JSON.stringify({ message }), inspect(message), inspect({ nested: [message] }), `${message}`, maskFields(logon)]) {
      expect(text).not.toContain('hunter2');
      expect(text).toContain('554=***');
    }
  });

  it('escapes unprintable bytes and cuts long output', () => {
    expect(maskFrame(Buffer.from([0x00, 0x41, 0xff]))).toBe('\\x00A\\xff');
    expect(maskFrame(Buffer.alloc(2000, 0x41), 100).length).toBeLessThanOrEqual(103);
  });
});

describe('decimal text', () => {
  it('recognises plain decimal notation only', () => {
    for (const text of ['0', '1.06625', '-3.5', '+2', '.5', '5.', '0001.10']) expect(isDecimal(text)).toBe(true);
    for (const text of ['', '.', '-', '1e5', '1,5', '0x10', ' 1', '1.2.3', 'NaN']) expect(isDecimal(text)).toBe(false);
  });

  it('converts to an exact scaled integer and back', () => {
    expect(decimalToScaled('1.06625', 5)).toBe(106625n);
    expect(decimalToScaled('1.0663', 5)).toBe(106630n);
    expect(decimalToScaled('-0.01', 2)).toBe(-1n);
    expect(decimalToScaled('10000', 2)).toBe(1000000n);
    expect(scaledToDecimal(106630n, 5)).toBe('1.0663');
    expect(scaledToDecimal(106630n, 5, true)).toBe('1.06630');
    expect(scaledToDecimal(-1n, 2)).toBe('-0.01');
    expect(scaledToDecimal(5n, 0)).toBe('5');
    expect(scaledToDecimal(0n, 3)).toBe('0');
  });

  it('refuses to round when scaling', () => {
    expect(() => decimalToScaled('1.066251', 5)).toThrow(/more than 5 fraction/);
    expect(decimalToScaled('1.066250', 5)).toBe(106625n);
    expect(() => decimalToScaled('abc', 2)).toThrow(FixParseError);
  });

  it('keeps digits that a float would lose', () => {
    // 0.1 + 0.2 is the classic case; as scaled integers the sum is exact.
    expect(decimalToScaled('0.1', 1) + decimalToScaled('0.2', 1)).toBe(3n);
    expect(decimalToScaled('9007199254740993.01', 2)).toBe(900719925474099301n);
    expect(decimalToNumber('9007199254740993')).toBe(9007199254740992); // the explicit, lossy path
    expect(decimalToNumber('1.06625')).toBe(1.06625);
    expect(decimalToNumber('-0.5')).toBe(-0.5);
  });

  it('compares exactly', () => {
    expect(compareDecimals('1.10', '1.1')).toBe(0);
    expect(compareDecimals('1.06625', '1.0663')).toBe(-1);
    expect(compareDecimals('10', '9.99999')).toBe(1);
    expect(compareDecimals('-1', '0')).toBe(-1);
    expect(compareDecimals('-2', '-1')).toBe(-1);
    expect(compareDecimals('0', '-0.0')).toBe(0);
    expect(compareDecimals('9007199254740993', '9007199254740992')).toBe(1);
  });

  it('turns caller input into wire text without inventing digits', () => {
    expect(toDecimalString('1.0700')).toBe('1.0700');
    expect(toDecimalString(1000)).toBe('1000');
    expect(toDecimalString(1.07162)).toBe('1.07162');
    expect(toDecimalString(10n)).toBe('10');
    expect(toDecimalString(1e-7)).toBe('0.0000001');
    expect(toDecimalString(1.5e21)).toBe('1500000000000000000000');
    expect(toDecimalString(-2.5e-7)).toBe('-0.00000025');
    expect(() => toDecimalString(Number.NaN)).toThrow(FixParseError);
    expect(() => toDecimalString(Number.POSITIVE_INFINITY)).toThrow(FixParseError);
    expect(() => toDecimalString('1e5')).toThrow(FixParseError);
  });
});

describe('UTC timestamps', () => {
  it('formats with and without milliseconds', () => {
    const time = Date.UTC(2017, 0, 17, 8, 3, 4, 509);
    expect(formatUtcTimestamp(time)).toBe('20170117-08:03:04.509');
    expect(formatUtcTimestamp(new Date(time), false)).toBe('20170117-08:03:04');
  });

  it('parses both forms', () => {
    expect(parseUtcTimestamp('20170117-08:03:04.509')).toBe(Date.UTC(2017, 0, 17, 8, 3, 4, 509));
    expect(parseUtcTimestamp('20170117-08:03:04')).toBe(Date.UTC(2017, 0, 17, 8, 3, 4));
  });

  it('rejects anything else', () => {
    for (const text of ['', '2017-01-17T08:03:04Z', '20170117 08:03:04', '20171317-08:03:04', '20170117-25:03:04', '20170230-08:03:04', '20170117-08:03:04.5']) {
      expect(() => parseUtcTimestamp(text)).toThrow(FixParseError);
    }
  });
});

describe('wire helper', () => {
  it('matches the encoder', () => {
    expect(wire('8=FIX.4.4|9=5|35=0|10=163')).toEqual(Buffer.from('8=FIX.4.4\x019=5\x0135=0\x0110=163\x01', 'latin1'));
  });
});
