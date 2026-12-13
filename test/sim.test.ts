import * as net from 'node:net';
import { inspect } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CTraderFixError,
  FrameSplitter,
  decodeMessage,
  encodeMessage,
  formatUtcTimestamp,
  type FixField,
  type FixMessage,
} from '../src/index.js';
import { DEFAULT_SIM_ACCOUNT, DEFAULT_SYMBOLS, FixSimulator, seededRandom } from '../src/sim/index.js';
import { rawFrame, waitFor } from './helpers.js';

/**
 * A bare socket that speaks through the codec only, so that the simulator is
 * checked by something other than the client it was written for.
 */
class RawPeer {
  readonly messages: FixMessage[] = [];
  closed = false;
  private readonly splitter = new FrameSplitter();
  private seq = 1;

  private constructor(
    private readonly socket: net.Socket,
    private readonly subId: 'QUOTE' | 'TRADE',
  ) {
    socket.on('data', chunk => {
      for (const result of this.splitter.push(chunk)) {
        if (result.kind === 'frame') this.messages.push(decodeMessage(result.frame));
      }
    });
    socket.on('close', () => (this.closed = true));
    socket.on('error', () => {});
  }

  static connect(port: number, subId: 'QUOTE' | 'TRADE'): Promise<RawPeer> {
    return new Promise((resolve, reject) => {
      const socket = net.connect({ host: '127.0.0.1', port });
      socket.once('error', reject);
      socket.once('connect', () => resolve(new RawPeer(socket, subId)));
    });
  }

  send(msgType: string, body: FixField[], seqNum?: number): number {
    const used = seqNum ?? this.seq++;
    this.socket.write(
      encodeMessage([
        [35, msgType],
        [49, DEFAULT_SIM_ACCOUNT.senderCompId],
        [56, 'CSERVER'],
        [34, String(used)],
        [52, formatUtcTimestamp(Date.now())],
        [57, this.subId],
        [50, this.subId],
        ...body,
      ]),
    );
    return used;
  }

  logon(overrides: Record<number, string> = {}): void {
    const body = new Map<number, string>([
      [98, '0'],
      [108, '30'],
      [141, 'Y'],
      [553, DEFAULT_SIM_ACCOUNT.username],
      [554, DEFAULT_SIM_ACCOUNT.password],
    ]);
    for (const [tag, value] of Object.entries(overrides)) body.set(Number(tag), value);
    this.send('A', [...body]);
  }

  writeRaw(bytes: Uint8Array | string): void {
    this.socket.write(bytes);
  }

  next(count: number): Promise<FixMessage[]> {
    return waitFor(() => (this.messages.length >= count ? this.messages : undefined), 2000, `${count} message(s) from the simulator`);
  }

  destroy(): void {
    this.socket.destroy();
  }
}

let sim: FixSimulator | undefined;
const peers: RawPeer[] = [];

async function peer(kind: 'QUOTE' | 'TRADE'): Promise<RawPeer> {
  const created = await RawPeer.connect(kind === 'QUOTE' ? sim!.quotePort : sim!.tradePort, kind);
  peers.push(created);
  return created;
}

afterEach(async () => {
  peers.splice(0).forEach(item => item.destroy());
  await sim?.stop();
  sim = undefined;
});

describe('price generator', () => {
  it('gives the same prices for the same seed', async () => {
    const run = async (seed: number): Promise<string[]> => {
      const instance = await FixSimulator.start({ seed });
      const seen: string[] = [];
      for (let i = 0; i < 200; i++) {
        instance.tick();
        seen.push(DEFAULT_SYMBOLS.map(symbol => `${instance.price(symbol.id).bid}/${instance.price(symbol.id).ask}`).join(' '));
      }
      await instance.stop();
      return seen;
    };
    const [first, again, other] = await Promise.all([run(7), run(7), run(8)]);
    expect(again).toEqual(first);
    expect(other).not.toEqual(first);
    expect(new Set(first).size).toBeGreaterThan(100);
  });

  it('keeps the spread and stays on the price grid', async () => {
    sim = await FixSimulator.start({ seed: 3 });
    for (let i = 0; i < 500; i++) {
      sim.tick();
      const { bid, ask } = sim.price(1);
      expect(bid).toMatch(/^\d+(\.\d{1,5})?$/);
      // Opening spread of EURUSD is three steps of the fifth decimal.
      expect(Math.round((Number(ask) - Number(bid)) * 100000)).toBe(3);
    }
  });

  it('has a seeded generator that repeats and stays in range', () => {
    const a = seededRandom(42);
    const b = seededRandom(42);
    for (let i = 0; i < 1000; i++) {
      const value = a();
      expect(value).toBe(b());
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThan(1);
    }
  });

  it('refuses prices that make no sense', async () => {
    sim = await FixSimulator.start();
    expect(() => sim!.setPrice(1, '1.2', '1.1')).toThrow(CTraderFixError);
    expect(() => sim!.setPrice(1, '0', '1.1')).toThrow(CTraderFixError);
    expect(() => sim!.setPrice(1, '1.123456', '1.2')).toThrow(CTraderFixError);
    expect(() => sim!.setPrice(12345, '1', '2')).toThrow(CTraderFixError);
    expect(() => sim!.price(12345)).toThrow(CTraderFixError);
  });

  it('refuses a symbol table with impossible prices', async () => {
    await expect(FixSimulator.start({ symbols: [{ id: 1, name: 'X', digits: 2, bid: '2', ask: '1' }] })).rejects.toThrow(CTraderFixError);
  });

  it('moves prices on a timer when asked to, and stops with stop()', async () => {
    sim = await FixSimulator.start({ seed: 5, tickIntervalMs: 5 });
    const opening = DEFAULT_SYMBOLS.map(symbol => symbol.bid).join(' ');
    await waitFor(() => DEFAULT_SYMBOLS.map(symbol => sim!.price(symbol.id).bid).join(' ') !== opening, 2000, 'a timed tick');
  });
});

describe('simulator on a bare socket', () => {
  it('answers a Logon in the shape of the documented response', async () => {
    sim = await FixSimulator.start();
    const raw = await peer('TRADE');
    raw.logon();
    const [answer] = await raw.next(1);
    expect(answer!.fields.map(field => field[0])).toEqual([8, 9, 35, 34, 49, 50, 52, 56, 57, 98, 108, 141, 10]);
    expect(answer!.msgType).toBe('A');
    expect(answer!.get(49)).toBe('CSERVER');
    expect(answer!.get(50)).toBe('TRADE');
    expect(answer!.get(56)).toBe(DEFAULT_SIM_ACCOUNT.senderCompId);
    expect(answer!.get(57)).toBe('TRADE');
    expect(answer!.get(34)).toBe('1');
    expect(answer!.get(108)).toBe('30');
    expect(sim.sessionCount).toBe(1);
  });

  it('answers a failed Logon with a Logout carrying the documented text, then closes', async () => {
    sim = await FixSimulator.start();
    const cases: Array<Record<number, string>> = [
      { 554: 'wrong' },
      { 553: '9999' },
      { 98: '1' },
      { 108: 'soon' },
    ];
    for (const overrides of cases) {
      const raw = await peer('TRADE');
      raw.logon(overrides);
      const [answer] = await raw.next(1);
      expect(answer!.msgType).toBe('5');
      expect(answer!.get(58)).toBe('InternalError: RET_INVALID_DATA');
      expect(answer!.has(57)).toBe(false);
      await waitFor(() => raw.closed, 2000, 'the connection to close');
    }
    expect(sim.sessionCount).toBe(0);
  });

  it('wants SenderSubID QUOTE on the price connection, as the documentation says', async () => {
    sim = await FixSimulator.start();
    const socket = net.connect({ host: '127.0.0.1', port: sim.quotePort });
    const chunks: Buffer[] = [];
    socket.on('data', chunk => chunks.push(chunk));
    socket.on('error', () => {});
    await new Promise(resolve => socket.once('connect', resolve));
    socket.write(
      encodeMessage([
        [35, 'A'],
        [49, DEFAULT_SIM_ACCOUNT.senderCompId],
        [56, 'CSERVER'],
        [34, '1'],
        [52, formatUtcTimestamp(Date.now())],
        [57, 'QUOTE'],
        [98, '0'],
        [108, '30'],
        [141, 'Y'],
        [553, DEFAULT_SIM_ACCOUNT.username],
        [554, DEFAULT_SIM_ACCOUNT.password],
      ]),
    );
    await waitFor(() => chunks.length > 0, 2000, 'an answer');
    expect(decodeMessage(Buffer.concat(chunks)).msgType).toBe('5');
    socket.destroy();
  });

  it('closes without a word when the first message is not a Logon, or is not FIX', async () => {
    sim = await FixSimulator.start();
    const early = await peer('TRADE');
    early.send('1', [[112, 'hello']]);
    await waitFor(() => early.closed, 2000, 'the connection to close');
    expect(early.messages).toEqual([]);

    const noise = await peer('QUOTE');
    noise.writeRaw('8=FIX.4.4\x019=5\x0135=A\x0110=000\x01');
    await waitFor(() => noise.closed, 2000, 'the connection to close');
    expect(noise.messages).toEqual([]);
  });

  it('closes without a word, and keeps running, when a Logon names no sender', async () => {
    sim = await FixSimulator.start();
    const header = ['35=A', '56=CSERVER', '34=1', `52=${formatUtcTimestamp(Date.now())}`, '57=TRADE', '50=TRADE'];
    const body = ['98=0', '108=30', '141=Y', '553=1001', `554=${DEFAULT_SIM_ACCOUNT.password}`];
    for (const sender of [[], ['49=']]) {
      const nameless = await peer('TRADE');
      nameless.writeRaw(rawFrame([...header, ...sender, ...body]));
      await waitFor(() => nameless.closed, 2000, 'the simulator to close the connection');
      expect(nameless.messages).toEqual([]);
    }
    // The process is still there and still serves.
    const next = await peer('TRADE');
    next.logon();
    expect((await next.next(1))[0]!.msgType).toBe('A');
  });

  it('keeps the logon password out of its log and out of what printing it shows', async () => {
    const password = 'S3cr3t-PW-xyz';
    sim = await FixSimulator.start({ accounts: [{ senderCompId: 'demo.sim.1001', password }] });
    const trade = await peer('TRADE');
    trade.logon({ 554: password });
    await trade.next(1);
    const wrong = await peer('TRADE');
    wrong.logon({ 554: `${password}-wrong` });
    await wrong.next(1);

    const logons = sim.log.filter(entry => entry.direction === 'in' && entry.message.msgType === 'A');
    expect(logons).toHaveLength(2);
    expect(logons.map(entry => entry.message.get(554))).toEqual(['***', '***']);
    for (const text of [
      inspect(sim, { depth: 12 }),
      inspect(sim, { depth: 12, showHidden: true }),
      inspect(sim.log, { depth: 12 }),
      inspect(sim.log[0]!.message, { customInspect: false, depth: 12 }),
      inspect(sim.log[0]!.message.fields),
      JSON.stringify(sim.log),
      JSON.stringify(sim),
      String(sim.log[0]!.message),
    ]) {
      expect(text).not.toContain(password);
    }
    // Everything else about the Logon is logged as it was.
    expect(logons[0]!.message.get(553)).toBe('1001');
    expect(logons[0]!.message.get(49)).toBe('demo.sim.1001');
  });

  it('keeps the connection and says nothing when a damaged frame arrives after logon', async () => {
    sim = await FixSimulator.start();
    const raw = await peer('TRADE');
    raw.logon();
    await raw.next(1);
    raw.writeRaw('8=FIX.4.4\x019=5\x0135=0\x0110=000\x01');
    raw.send('1', [[112, 'still-there']]);
    const messages = await raw.next(2);
    expect(messages[1]!.msgType).toBe('0');
    expect(messages[1]!.get(112)).toBe('still-there');
    expect(raw.closed).toBe(false);
  });

  it('refuses application messages that belong to the other connection', async () => {
    sim = await FixSimulator.start();
    const quotes = await peer('QUOTE');
    quotes.logon();
    await quotes.next(1);
    quotes.send('D', [[11, 'a'], [55, '1'], [54, '1'], [60, formatUtcTimestamp(Date.now())], [38, '1000'], [40, '1']]);
    const quoteAnswer = (await quotes.next(2))[1]!;
    expect(quoteAnswer.msgType).toBe('j');
    expect(quoteAnswer.get(372)).toBe('D');
    expect(quoteAnswer.get(58)).toContain('not supported on the QUOTE connection');

    const trade = await peer('TRADE');
    trade.logon();
    await trade.next(1);
    trade.send('V', [[262, 'm1'], [263, '1'], [264, '1'], [265, '1'], [267, '2'], [269, '0'], [269, '1'], [146, '1'], [55, '1']]);
    const tradeAnswer = (await trade.next(2))[1]!;
    expect(tradeAnswer.msgType).toBe('j');
    expect(tradeAnswer.get(372)).toBe('V');
  });

  it('answers a New Order Single without a required tag with a session Reject naming the tag', async () => {
    sim = await FixSimulator.start();
    const raw = await peer('TRADE');
    raw.logon();
    await raw.next(1);
    const seq = raw.send('D', [[11, 'a'], [55, '1'], [54, '1'], [60, formatUtcTimestamp(Date.now())], [40, '1']]);
    const answer = (await raw.next(2))[1]!;
    expect(answer.msgType).toBe('3');
    expect(answer.get(45)).toBe(String(seq));
    expect(answer.get(371)).toBe('38');
    expect(answer.get(372)).toBe('D');
    expect(answer.get(373)).toBe('1');
  });

  it('refuses a quantity that is not above zero or has more than two decimal places', async () => {
    sim = await FixSimulator.start();
    const raw = await peer('TRADE');
    raw.logon();
    await raw.next(1);
    const order = (id: string, quantity: string): FixField[] => [[11, id], [55, '1'], [54, '1'], [60, formatUtcTimestamp(Date.now())], [38, quantity], [40, '1']];
    raw.send('D', order('a', '0.001'));
    raw.send('D', order('b', '0'));
    raw.send('D', order('c', '-5'));
    const answers = (await raw.next(4)).slice(1);
    expect(answers.map(message => [message.msgType, message.get(379)])).toEqual([['j', 'a'], ['j', 'b'], ['j', 'c']]);
    expect(answers[0]!.get(58)).toContain('OrderQty 0.001');
  });

  it('asks for a resend when the client skips a number, and logs out when the number goes backwards', async () => {
    sim = await FixSimulator.start();
    const raw = await peer('TRADE');
    raw.logon();
    await raw.next(1);
    raw.send('1', [[112, 'ahead']], 5);
    const resend = (await raw.next(2))[1]!;
    expect(resend.msgType).toBe('2');
    expect(resend.get(7)).toBe('2');
    expect(resend.get(16)).toBe('0');

    // Fill the gap, as this package does, then carry on.
    raw.send('4', [[43, 'Y'], [122, formatUtcTimestamp(Date.now())], [123, 'Y'], [36, '6']], 2);
    raw.send('1', [[112, 'in-order']], 6);
    const heartbeat = (await raw.next(3))[2]!;
    expect(heartbeat.msgType).toBe('0');
    expect(heartbeat.get(112)).toBe('in-order');

    raw.send('1', [[112, 'old']], 3);
    const logout = (await raw.next(4))[3]!;
    expect(logout.msgType).toBe('5');
    expect(logout.get(58)).toBe('MsgSeqNum too low, expecting 7 but received 3');
    await waitFor(() => raw.closed, 2000, 'the connection to close');
  });

  it('resends application messages as possible duplicates and fills the gaps left by session messages', async () => {
    sim = await FixSimulator.start();
    const raw = await peer('TRADE');
    raw.logon();
    await raw.next(1); // 1: Logon answer
    raw.send('AN', [[710, 'p1']]); // 2: Position Report
    raw.send('1', [[112, 't']]); // 3: Heartbeat
    raw.send('x', [[320, 's1'], [559, '0']]); // 4: Security List
    await raw.next(4);
    raw.send('2', [[7, '1'], [16, '0']]);
    const all = await raw.next(8);
    const replay = all.slice(4).map(message => [message.msgType, message.get(34), message.get(43), message.get(36)]);
    expect(replay).toEqual([
      ['4', '1', 'Y', '2'],
      ['AP', '2', 'Y', undefined],
      ['4', '3', 'Y', '4'],
      ['y', '4', 'Y', undefined],
    ]);
    expect(all[5]!.has(122)).toBe(true);
    // Replays do not use up new numbers.
    raw.send('1', [[112, 'after']]);
    expect((await raw.next(9))[8]!.get(34)).toBe('5');
  });

  it('answers a Logout with a Logout and closes', async () => {
    sim = await FixSimulator.start();
    const raw = await peer('QUOTE');
    raw.logon();
    await raw.next(1);
    raw.send('5', []);
    expect((await raw.next(2))[1]!.msgType).toBe('5');
    await waitFor(() => raw.closed, 2000, 'the connection to close');
    await waitFor(() => sim!.sessionCount === 0, 2000, 'the session to end');
  });

  it('sends heartbeats at the interval the client asked for', async () => {
    sim = await FixSimulator.start();
    const raw = await peer('TRADE');
    raw.logon({ 108: '1' });
    const messages = await waitFor(() => (raw.messages.length >= 2 ? raw.messages : undefined), 3000, 'a heartbeat');
    expect(messages[1]!.msgType).toBe('0');
  });

  it('listens on the ports it is given and frees them on stop', async () => {
    const first = await FixSimulator.start();
    const { quotePort, tradePort } = first;
    expect(quotePort).not.toBe(tradePort);
    await first.stop();
    sim = await FixSimulator.start({ quotePort, tradePort });
    expect(sim.quotePort).toBe(quotePort);
    expect(sim.tradePort).toBe(tradePort);
    expect(sim.host).toBe('127.0.0.1');
  });
});
