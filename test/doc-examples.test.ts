import { describe, expect, it } from 'vitest';
import {
  FrameSplitter,
  Groups,
  decodeMessage,
  encodeMessage,
  type FixField,
} from '../src/codec/index.js';
import { FixBodyLengthError, FixParseError } from '../src/errors.js';
import { DOC_EXAMPLES } from './fixtures/doc-examples.js';
import { wire } from './helpers.js';

/** The fields a caller would hand to the encoder: everything but tags 8, 9 and 10. */
function payload(fields: readonly FixField[]): FixField[] {
  return fields.filter(([tag]) => tag !== 8 && tag !== 9 && tag !== 10);
}

describe('example messages from the official documentation', () => {
  it('covers every example on the three pages that print messages', () => {
    expect(DOC_EXAMPLES).toHaveLength(45);
    const pages = new Set(DOC_EXAMPLES.map(example => example.page.split('#')[0]));
    expect([...pages].sort()).toEqual([
      'https://help.ctrader.com/fix/communication-model/',
      'https://help.ctrader.com/fix/sending-and-receiving-messages/',
      'https://help.ctrader.com/fix/specification/',
    ]);
    expect(DOC_EXAMPLES.filter(example => example.verifies === 'as-printed')).toHaveLength(0);
    expect(DOC_EXAMPLES.filter(example => example.verifies === 'without-live-prefix')).toHaveLength(28);
    expect(DOC_EXAMPLES.filter(example => example.verifies === 'without-stray-space')).toHaveLength(2);
    expect(DOC_EXAMPLES.filter(example => example.verifies === 'no')).toHaveLength(15);
  });

  describe.each(DOC_EXAMPLES.map((example, index) => ({ ...example, index })))('#$index $title', example => {
    const printed = wire(example.text);

    it('reads field by field', () => {
      const message = decodeMessage(printed, { verify: false });
      expect(message.msgType).toBe(example.msgType);
      expect(message.get(8)).toBe('FIX.4.4');
      expect(message.getInt(9)).toBe(example.printedBodyLength);
      expect(message.fields[message.fields.length - 1]![0]).toBe(10);
    });

    it('is reported as printed with a wrong BodyLength, and the real length is found', () => {
      const error = (() => {
        try {
          decodeMessage(printed);
        } catch (e) {
          return e;
        }
      })();
      expect(error).toBeInstanceOf(FixBodyLengthError);
      expect((error as FixBodyLengthError).declared).toBe(example.printedBodyLength);
      expect((error as FixBodyLengthError).actual).toBe(example.realBodyLength);
      // The splitter reports the same thing and stays in step: a message that follows is still found.
      const next = encodeMessage([[35, '0'], [34, '2']]);
      const results = new FrameSplitter().push(Buffer.concat([printed, next]));
      expect(results).toHaveLength(2);
      expect(results[0]!.kind).toBe('error');
      expect(results[0]!.kind === 'error' && results[0]!.error).toBeInstanceOf(FixBodyLengthError);
      expect(results[1]).toEqual({ kind: 'frame', frame: next });
    });

    it('survives a round trip through the encoder', () => {
      const fields = payload(decodeMessage(printed, { verify: false }).fields);
      const again = decodeMessage(encodeMessage(fields));
      expect(payload(again.fields)).toEqual(fields);
    });

    if (example.verifies === 'without-live-prefix') {
      const captured = wire(example.text.replace('live.', ''));

      it('verifies byte for byte once "live." is taken out of the CompID', () => {
        const message = decodeMessage(captured);
        expect(message.getInt(9)).toBe(example.printedBodyLength);
        expect(new FrameSplitter().push(captured)).toEqual([{ kind: 'frame', frame: captured }]);
      });

      it('is reproduced exactly by the encoder from its fields', () => {
        const fields = payload(decodeMessage(captured).fields);
        expect(encodeMessage(fields).equals(captured)).toBe(true);
      });
    } else if (example.verifies === 'without-stray-space') {
      // The walkthrough page prints SendingTime as "20170117- 08:03:04".
      expect(example.text).toContain('- ');
      const captured = wire(example.text.replace('- ', '-'));

      it('verifies byte for byte once the stray space in SendingTime is taken out', () => {
        const message = decodeMessage(captured);
        expect(message.getInt(9)).toBe(example.printedBodyLength);
        expect(new FrameSplitter().push(captured)).toEqual([{ kind: 'frame', frame: captured }]);
      });

      it('is reproduced exactly by the encoder from its fields', () => {
        const fields = payload(decodeMessage(captured).fields);
        expect(encodeMessage(fields).equals(captured)).toBe(true);
      });
    } else {
      it('does not verify with "live." or a stray space taken out either', () => {
        expect(() => decodeMessage(wire(example.text.replace('live.', '')))).toThrow();
        expect(() => decodeMessage(wire(example.text.replace('- ', '-')))).toThrow();
        expect(() => decodeMessage(wire(example.text.replace('live.', '').replace('- ', '-')))).toThrow();
      });
    }
  });

  it('reads the repeating groups of the market data examples', () => {
    const byTitle = (title: string, nth = 0) =>
      decodeMessage(wire(DOC_EXAMPLES.filter(example => example.title === title)[nth]!.text), { verify: false });

    const spot = byTitle('Market Data Request, For Spots, response');
    expect(spot.group(Groups.SnapshotEntries).map(entry => [entry.get(269), entry.get(270)])).toEqual([
      ['0', '1.06625'],
      ['1', '1.0663'],
    ]);

    const depthSnapshot = byTitle('Market Data Request, For Depths, responses', 0);
    const levels = depthSnapshot.group(Groups.SnapshotEntries);
    expect(levels).toHaveLength(6);
    expect(levels[0]).toEqual(new Map([[269, '1'], [270, '1.11132'], [271, '3000000'], [278, '16']]));

    const update = byTitle('Market Data Request, For Depths, responses', 2);
    const changes = update.group(Groups.IncrementalEntries);
    expect(changes).toHaveLength(8);
    expect(changes.filter(entry => entry.get(279) === '2').map(entry => entry.get(278))).toEqual(['7477', '7468', '7467', '7484']);
    expect(changes[3]).toEqual(new Map([[279, '0'], [269, '1'], [278, '7496'], [55, '1'], [270, '1.06931'], [271, '34580000']]));

    const request = byTitle('Market Data Request, For Spots, request');
    expect(request.group(Groups.MDEntryTypes).map(entry => entry.get(269))).toEqual(['0', '1']);
    expect(request.group(Groups.RelatedSym).map(entry => entry.get(55))).toEqual(['1']);
  });

  it('reads the single-symbol Security List and notices that the long example was cut short', () => {
    const single = decodeMessage(wire(DOC_EXAMPLES.find(example => example.title === 'Security List Request, response')!.text), { verify: false });
    expect(single.group(Groups.Securities)).toEqual([new Map([[55, '39'], [1007, 'NZDCHF'], [1008, '4']])]);

    // The documentation announces 143 symbols (146=143) and prints 55 of them.
    const long = decodeMessage(wire(DOC_EXAMPLES.find(example => example.title === 'Security List, response')!.text), { verify: false });
    expect(long.get(146)).toBe('143');
    expect(long.getAll(55)).toHaveLength(55);
    expect(() => long.group(Groups.Securities)).toThrow(FixParseError);
  });
});
