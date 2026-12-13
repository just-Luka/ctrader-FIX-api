import { describe, expect, it } from 'vitest';
import {
  FrameSplitter,
  decodeMessage,
  encodeMessage,
  type FixField,
  type SplitResult,
} from '../src/codec/index.js';
import {
  FixBodyLengthError,
  FixChecksumError,
  FixGarbageError,
  FixParseError,
} from '../src/errors.js';
import { DOC_EXAMPLES } from './fixtures/doc-examples.js';
import { lcg, wire } from './helpers.js';

const A = encodeMessage([[35, '0'], [34, '1'], [49, 'CSERVER']]);
const B = encodeMessage([[35, '8'], [34, '2'], [11, 'abc'], [58, 'text with 10=123 and 8=FIX inside']]);
const C = encodeMessage([[35, 'W'], [34, '3'], [55, '1'], [268, '2'], [269, '0'], [270, '1.06625'], [269, '1'], [270, '1.0663']]);

function frames(results: SplitResult[]): Buffer[] {
  return results.flatMap(result => (result.kind === 'frame' ? [result.frame] : []));
}

function errors(results: SplitResult[]): Error[] {
  return results.flatMap(result => (result.kind === 'error' ? [result.error] : []));
}

function withChecksumBroken(frame: Buffer): Buffer {
  const copy = Buffer.from(frame);
  const at = copy.length - 2;
  copy[at] = copy[at] === 0x39 ? 0x30 : copy[at]! + 1;
  return copy;
}

function withLength(frame: Buffer, change: (length: number) => number): Buffer {
  const text = frame.toString('latin1');
  const match = /\x019=(\d+)\x01/.exec(text)!;
  return Buffer.from(text.replace(match[0], `\x019=${change(Number(match[1]))}\x01`), 'latin1');
}

describe('FrameSplitter', () => {
  it('returns a whole frame as it is', () => {
    const splitter = new FrameSplitter();
    expect(splitter.push(A)).toEqual([{ kind: 'frame', frame: A }]);
    expect(splitter.pendingBytes).toBe(0);
  });

  it('separates frames that arrive merged in one chunk', () => {
    const results = new FrameSplitter().push(Buffer.concat([A, B, C]));
    expect(results).toEqual([
      { kind: 'frame', frame: A },
      { kind: 'frame', frame: B },
      { kind: 'frame', frame: C },
    ]);
  });

  it('joins a frame split at every possible byte position', () => {
    const real = wire(DOC_EXAMPLES[9]!.text.replace('live.', '')); // a 700-byte depth update
    for (const frame of [A, B, C, real]) {
      for (let at = 1; at < frame.length; at++) {
        const splitter = new FrameSplitter();
        const first = splitter.push(frame.subarray(0, at));
        expect(first, `first part, split at ${at}`).toEqual([]);
        const second = splitter.push(frame.subarray(at));
        expect(second, `second part, split at ${at}`).toEqual([{ kind: 'frame', frame }]);
        expect(splitter.pendingBytes).toBe(0);
      }
    }
  });

  it('joins three merged frames split at every possible byte position', () => {
    const stream = Buffer.concat([A, B, C]);
    for (let at = 1; at < stream.length; at++) {
      const splitter = new FrameSplitter();
      const results = [...splitter.push(stream.subarray(0, at)), ...splitter.push(stream.subarray(at))];
      expect(results, `split at ${at}`).toEqual([
        { kind: 'frame', frame: A },
        { kind: 'frame', frame: B },
        { kind: 'frame', frame: C },
      ]);
    }
  });

  it('handles a stream delivered one byte at a time', () => {
    const stream = Buffer.concat([A, B, C]);
    const splitter = new FrameSplitter();
    const results: SplitResult[] = [];
    for (const byte of stream) results.push(...splitter.push(Buffer.from([byte])));
    expect(frames(results)).toEqual([A, B, C]);
    expect(errors(results)).toEqual([]);
  });

  it('skips garbage before the first frame and reports how much', () => {
    const results = new FrameSplitter().push(Buffer.concat([Buffer.from('\r\nHTTP/1.1 400\r\n'), A]));
    expect(results).toHaveLength(2);
    const error = errors(results)[0] as FixGarbageError;
    expect(error).toBeInstanceOf(FixGarbageError);
    expect(error.skippedBytes).toBe(16);
    expect(error.frameText).toBe('\\x0d\\x0aHTTP/1.1 400\\x0d\\x0a');
    expect(frames(results)).toEqual([A]);
  });

  it('skips garbage between frames, also when it ends like the start of a message', () => {
    const splitter = new FrameSplitter();
    const results = [
      ...splitter.push(Buffer.concat([A, Buffer.from('junk8=F')])),
      ...splitter.push(Buffer.concat([Buffer.from('oo'), B])),
    ];
    expect(frames(results)).toEqual([A, B]);
    expect(errors(results).every(error => error instanceof FixGarbageError)).toBe(true);
    const skipped = errors(results).reduce((sum, error) => sum + (error as FixGarbageError).skippedBytes, 0);
    expect(skipped).toBe('junk8=Foo'.length);
  });

  it('keeps a partial start that arrives at the end of garbage', () => {
    const splitter = new FrameSplitter();
    const first = splitter.push(Buffer.concat([Buffer.from('zz'), A.subarray(0, 3)]));
    expect(errors(first)).toHaveLength(1);
    expect(splitter.pendingBytes).toBe(3);
    expect(splitter.push(A.subarray(3))).toEqual([{ kind: 'frame', frame: A }]);
  });

  it('reports a wrong CheckSum and stays in step', () => {
    const results = new FrameSplitter().push(Buffer.concat([A, withChecksumBroken(B), C]));
    expect(results.map(result => result.kind)).toEqual(['frame', 'error', 'frame']);
    expect(errors(results)[0]).toBeInstanceOf(FixChecksumError);
    expect(frames(results)).toEqual([A, C]);
  });

  it('reports a BodyLength that is too short and stays in step', () => {
    const bad = withLength(B, length => length - 3);
    const results = new FrameSplitter().push(Buffer.concat([bad, C]));
    expect(results.map(result => result.kind)).toEqual(['error', 'frame']);
    const error = errors(results)[0] as FixBodyLengthError;
    expect(error).toBeInstanceOf(FixBodyLengthError);
    expect(error.actual! - error.declared).toBe(3);
    expect(frames(results)).toEqual([C]);
  });

  it('reports a BodyLength that is too long as soon as the next message shows it', () => {
    const bad = withLength(B, length => length + 40);
    const splitter = new FrameSplitter();
    // Alone, the frame looks unfinished: the splitter waits.
    expect(splitter.push(bad)).toEqual([]);
    expect(splitter.pendingBytes).toBe(bad.length);
    const results = splitter.push(C);
    expect(results.map(result => result.kind)).toEqual(['error', 'frame']);
    const error = errors(results)[0] as FixBodyLengthError;
    expect(error.declared - error.actual!).toBe(40);
    expect(frames(results)).toEqual([C]);
  });

  it('reports a too-long BodyLength when both messages arrive together or byte by byte', () => {
    const bad = withLength(A, length => length + 5);
    const stream = Buffer.concat([bad, B, C]);
    expect(new FrameSplitter().push(stream).map(result => result.kind)).toEqual(['error', 'frame', 'frame']);
    const splitter = new FrameSplitter();
    const results: SplitResult[] = [];
    for (const byte of stream) results.push(...splitter.push(Buffer.from([byte])));
    expect(results.map(result => result.kind)).toEqual(['error', 'frame', 'frame']);
    expect(frames(results)).toEqual([B, C]);
  });

  it('waits for the real end when a too-short BodyLength frame is still arriving', () => {
    const bad = withLength(B, length => length - 10);
    const splitter = new FrameSplitter();
    expect(splitter.push(bad.subarray(0, bad.length - 4))).toEqual([]);
    const results = splitter.push(Buffer.concat([bad.subarray(bad.length - 4), C]));
    expect(results.map(result => result.kind)).toEqual(['error', 'frame']);
    expect(frames(results)).toEqual([C]);
  });

  it('drops a frame with a wrong length and no trailer once the next message starts', () => {
    const noTrailer = Buffer.from('8=FIX.4.4\x019=5\x0135=0\x0158=no trailer here\x01', 'latin1');
    const results = new FrameSplitter().push(Buffer.concat([noTrailer, A]));
    expect(results.map(result => result.kind)).toEqual(['error', 'frame']);
    expect((errors(results)[0] as FixBodyLengthError).actual).toBeUndefined();
    expect(frames(results)).toEqual([A]);
  });

  it('treats a BodyLength beyond the limit as wrong instead of waiting for it', () => {
    const bad = withLength(A, () => 999999);
    const results = new FrameSplitter({ maxBodyLength: 1000 }).push(Buffer.concat([bad, B]));
    expect(results.map(result => result.kind)).toEqual(['error', 'frame']);
    expect(errors(results)[0]).toBeInstanceOf(FixBodyLengthError);
  });

  it('reports a header without BodyLength and finds the next message', () => {
    const broken = Buffer.from('8=FIX.4.4\x0135=0\x0110=000\x01', 'latin1');
    const results = new FrameSplitter().push(Buffer.concat([broken, A]));
    expect(results.map(result => result.kind)).toEqual(['error', 'frame']);
    expect(errors(results)[0]).toBeInstanceOf(FixParseError);
    expect(frames(results)).toEqual([A]);
  });

  it('reports a BodyLength that is not a number', () => {
    const broken = Buffer.from('8=FIX.4.4\x019=1x\x0135=0\x0110=000\x01', 'latin1');
    const results = new FrameSplitter().push(Buffer.concat([broken, A]));
    expect(errors(results)[0]).toBeInstanceOf(FixParseError);
    expect(frames(results)).toEqual([A]);
  });

  it('never shows the password in an error', () => {
    const logon = encodeMessage([[35, 'A'], [34, '1'], [553, '1001'], [554, 'hunter2!']]);
    const cases = [withChecksumBroken(logon), withLength(logon, length => length - 2), Buffer.concat([Buffer.from('554=hunter2!\x01'), A])];
    for (const bytes of cases) {
      const results = new FrameSplitter().push(Buffer.concat([bytes, B]));
      const found = errors(results);
      expect(found.length).toBeGreaterThan(0);
      for (const error of found) {
        expect(JSON.stringify({ ...error, message: error.message })).not.toContain('hunter2');
        expect((error as FixChecksumError).frameText).toContain('554=***');
      }
    }
  });

  it('forgets a partial frame on reset', () => {
    const splitter = new FrameSplitter();
    splitter.push(A.subarray(0, 10));
    splitter.reset();
    expect(splitter.pendingBytes).toBe(0);
    expect(splitter.push(B)).toEqual([{ kind: 'frame', frame: B }]);
  });
});

describe('FrameSplitter, cost of a stream that arrives in small pieces', () => {
  // Work must grow with the number of bytes, not with its square. Each case
  // feeds about 600 kB one byte at a time. A splitter that copies or reads
  // again everything it holds on every byte needs several seconds for that
  // (about seven when this was measured); one that does not needs a small
  // fraction of a second, so the bound leaves it plenty of room.
  const SIZE = 600_000;
  const BOUND_MS = 2500;
  const filler = 'x'.repeat(SIZE);

  function dribble(splitter: FrameSplitter, bytes: Buffer): SplitResult[] {
    const results: SplitResult[] = [];
    for (let i = 0; i < bytes.length; i++) results.push(...splitter.push(bytes.subarray(i, i + 1)));
    return results;
  }

  it('one large frame', () => {
    const big = encodeMessage([[35, 'B'], [34, '2'], [58, filler]]);
    const splitter = new FrameSplitter();
    const started = performance.now();
    const results = dribble(splitter, Buffer.concat([A, big, C]));
    expect(performance.now() - started).toBeLessThan(BOUND_MS);
    expect(frames(results)).toEqual([A, big, C]);
    expect(errors(results)).toEqual([]);
    expect(splitter.pendingBytes).toBe(0);
  });

  it('a large frame whose BodyLength is too short, so that its end has to be searched for', () => {
    const big = withLength(encodeMessage([[35, 'B'], [34, '2'], [58, filler]]), () => 5);
    const splitter = new FrameSplitter();
    const started = performance.now();
    const results = dribble(splitter, Buffer.concat([big, C]));
    expect(performance.now() - started).toBeLessThan(BOUND_MS);
    expect(frames(results)).toEqual([C]);
    expect(errors(results)).toHaveLength(1);
    expect(errors(results)[0]).toBeInstanceOf(FixBodyLengthError);
    expect((errors(results)[0] as FixBodyLengthError).actual).toBe(big.length - 7 - big.indexOf('35=B'));
  });

  it('a large frame whose BodyLength is beyond the limit', () => {
    const big = withLength(encodeMessage([[35, 'B'], [34, '2'], [58, filler]]), () => 99_000_000);
    const splitter = new FrameSplitter();
    const started = performance.now();
    const results = dribble(splitter, Buffer.concat([big, C]));
    expect(performance.now() - started).toBeLessThan(BOUND_MS);
    expect(frames(results)).toEqual([C]);
    expect(errors(results)).toHaveLength(1);
  });

  it('many small frames, with nothing held once they are out', () => {
    const splitter = new FrameSplitter();
    const stream = Buffer.concat(Array.from({ length: 4000 }, (_unused, index) => [A, B, C][index % 3]!));
    const started = performance.now();
    const results = dribble(splitter, stream);
    expect(performance.now() - started).toBeLessThan(BOUND_MS);
    expect(frames(results)).toHaveLength(4000);
    expect(splitter.pendingBytes).toBe(0);
  });

  it('hands out frames that later input does not change', () => {
    const splitter = new FrameSplitter();
    const first = frames(splitter.push(Buffer.concat([A, B.subarray(0, 10)])));
    const copy = Buffer.from(first[0]!);
    const rest = frames(splitter.push(Buffer.concat([B.subarray(10), C, A, B, C])));
    expect(first[0]).toEqual(copy);
    expect(rest).toEqual([B, C, A, B, C]);
  });
});

describe('FrameSplitter, generated streams', () => {
  const VALUE_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789 .,:;=|-_/+*()<>!?';

  function randomMessage(random: () => number): FixField[] {
    const fields: FixField[] = [[35, ['0', '8', 'W', 'X', 'AP', 'j'][Math.floor(random() * 6)]!]];
    const count = Math.floor(random() * 12);
    for (let i = 0; i < count; i++) {
      let tag = 11 + Math.floor(random() * 1200);
      // Length tags would make the next field a data field; leave them out.
      if (tag === 90 || tag === 93 || tag === 95 || tag === 354) tag += 1;
      const length = 1 + Math.floor(random() * 24);
      let value = '';
      for (let j = 0; j < length; j++) value += VALUE_CHARS[Math.floor(random() * VALUE_CHARS.length)];
      // Now and then, text that looks like a trailer or a header.
      if (random() < 0.1) value += '10=123';
      if (random() < 0.05) value = `8=FIX.4.4 ${value}`;
      fields.push([tag, value]);
    }
    return fields;
  }

  function randomGarbage(random: () => number): Buffer {
    // Any bytes except "8", so that garbage cannot start a message by accident.
    const length = 1 + Math.floor(random() * 20);
    const bytes = Buffer.alloc(length);
    for (let i = 0; i < length; i++) {
      let byte = Math.floor(random() * 256);
      if (byte === 0x38) byte = 0x39;
      bytes[i] = byte;
    }
    return bytes;
  }

  function chunked(stream: Buffer, random: () => number): Buffer[] {
    const chunks: Buffer[] = [];
    let at = 0;
    while (at < stream.length) {
      const size = 1 + Math.floor(random() * random() * 120);
      chunks.push(stream.subarray(at, at + size));
      at += size;
    }
    return chunks;
  }

  it('every encoded message decodes to the same fields', () => {
    const random = lcg(20260101);
    for (let round = 0; round < 500; round++) {
      const fields = randomMessage(random);
      const decoded = decodeMessage(encodeMessage(fields));
      expect(decoded.fields.slice(2, -1)).toEqual(fields);
    }
  });

  it('any chunking of a clean stream gives back exactly the frames that went in', () => {
    const random = lcg(42);
    for (let round = 0; round < 200; round++) {
      const sent = Array.from({ length: 1 + Math.floor(random() * 8) }, () => encodeMessage(randomMessage(random)));
      const splitter = new FrameSplitter();
      const results = chunked(Buffer.concat(sent), random).flatMap(chunk => splitter.push(chunk));
      expect(errors(results), `round ${round}`).toEqual([]);
      expect(frames(results), `round ${round}`).toEqual(sent);
      expect(splitter.pendingBytes).toBe(0);
    }
  });

  it('garbage between frames is skipped, counted, and costs no frame', () => {
    const random = lcg(7);
    for (let round = 0; round < 200; round++) {
      const sent: Buffer[] = [];
      const parts: Buffer[] = [];
      let garbageBytes = 0;
      const count = 1 + Math.floor(random() * 6);
      for (let i = 0; i < count; i++) {
        if (random() < 0.5) {
          const garbage = randomGarbage(random);
          garbageBytes += garbage.length;
          parts.push(garbage);
        }
        const frame = encodeMessage(randomMessage(random));
        sent.push(frame);
        parts.push(frame);
      }
      const splitter = new FrameSplitter();
      const results = chunked(Buffer.concat(parts), random).flatMap(chunk => splitter.push(chunk));
      expect(frames(results), `round ${round}`).toEqual(sent);
      const found = errors(results);
      expect(found.every(error => error instanceof FixGarbageError), `round ${round}`).toBe(true);
      const skipped = found.reduce((sum, error) => sum + (error as FixGarbageError).skippedBytes, 0);
      expect(skipped, `round ${round}`).toBe(garbageBytes);
    }
  });

  it('a damaged frame in the middle costs only itself', () => {
    const random = lcg(99);
    for (let round = 0; round < 200; round++) {
      const sent = Array.from({ length: 3 + Math.floor(random() * 5) }, () => encodeMessage(randomMessage(random)));
      const victim = 1 + Math.floor(random() * (sent.length - 2));
      const damaged = sent.map((frame, index) => {
        if (index !== victim) return frame;
        return random() < 0.5 ? withChecksumBroken(frame) : withLength(frame, length => length + 1 + Math.floor(random() * 30));
      });
      const splitter = new FrameSplitter();
      const results = chunked(Buffer.concat(damaged), random).flatMap(chunk => splitter.push(chunk));
      expect(frames(results), `round ${round}`).toEqual(sent.filter((_, index) => index !== victim));
      expect(errors(results), `round ${round}`).toHaveLength(1);
    }
  });
});
