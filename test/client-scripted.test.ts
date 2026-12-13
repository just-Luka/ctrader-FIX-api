import { afterEach, describe, expect, it } from 'vitest';
import { inspect } from 'node:util';
import {
  CTraderFixError,
  FixBusinessRejectError,
  FixParseError,
  FixSessionRejectError,
  FixTimeoutError,
  type CloseInfo,
  type ExecutionReport,
  type TradeClient,
} from '../src/index.js';
import { rawFrame, sleep, waitFor } from './helpers.js';
import { accepted, quoteClientFor, scriptedServer, tradeClientFor, type ScriptedServer } from './scripted-server.js';

// What the client does when the other side misbehaves in ways the simulator
// never does. Each test scripts its own server.

let server: ScriptedServer | undefined;
let trade: TradeClient | undefined;

afterEach(async () => {
  await trade?.close().catch(() => {});
  await server?.close();
  trade = undefined;
  server = undefined;
});

/** Collects what a client reports while a test runs. */
function watch(client: TradeClient) {
  const errors: Error[] = [];
  const closes: CloseInfo[] = [];
  const reports: ExecutionReport[] = [];
  client.onError(error => errors.push(error));
  client.onClose(info => closes.push(info));
  client.onExecution(report => reports.push(report));
  return { errors, closes, reports };
}

const ORDER = { symbolId: 1, side: 'BUY', quantity: '1000' } as const;

describe('a well-framed message that is not valid FIX', () => {
  it('with an empty value is read, and the session carries on', async () => {
    server = await scriptedServer((message, s) => {
      if (message.msgType !== 'D') return;
      s.raw(rawFrame([...s.header('8', s.nextSeq++), `11=${message.get(11)}`, '37=501', '39=0', '150=0', '58=']));
    });
    trade = await tradeClientFor(server);
    const seen = watch(trade);
    const report = await trade.marketOrder(ORDER);
    expect(report.execType).toBe('NEW');
    expect(report.text).toBe('');
    await sleep(50);
    expect(seen.errors).toEqual([]);
    expect(server.of('2')).toEqual([]);
    expect(server.of('3')).toEqual([]);
    expect(trade.isOpen).toBe(true);
  });

  it('with a field that cannot be read is refused with a Reject, counted, and reported', async () => {
    server = await scriptedServer((message, s) => {
      if (message.msgType !== 'D') return;
      // Number 2 is used up by a message nobody can read; number 3 is the real answer.
      s.raw(rawFrame([...s.header('8', s.nextSeq++), '11=whatever', '5x=1']));
      s.send('8', accepted(message));
    });
    trade = await tradeClientFor(server);
    const seen = watch(trade);
    const report = await trade.marketOrder(ORDER);
    expect(report.execType).toBe('NEW');

    await waitFor(() => server!.of('3').length === 1, 1000, 'the Reject');
    const reject = server.of('3')[0]!;
    expect(reject.get(45)).toBe('2');
    expect(reject.get(372)).toBe('8');
    expect(reject.get(373)).toBe('0');
    expect(reject.get(58)).toContain('not a number');
    // The sequence number was counted: no gap, no resend, no lost order.
    expect(server.of('2')).toEqual([]);
    expect(seen.errors).toHaveLength(1);
    expect(seen.errors[0]).toBeInstanceOf(FixParseError);
    expect(seen.closes).toEqual([]);
    // The next request is answered in sequence as usual.
    const next = trade.marketOrder(ORDER);
    expect((await next).execType).toBe('NEW');
    expect(server.of('2')).toEqual([]);
  });
});

describe('a value that cannot be written as FIX', () => {
  const answering = () => scriptedServer((message, s) => {
    if (message.msgType === 'D') s.send('8', accepted(message));
  });

  it('is refused before anything is sent, and uses up no sequence number', async () => {
    server = await answering();
    trade = await tradeClientFor(server);
    const seen = watch(trade);

    const bad = [
      trade.marketOrder({ ...ORDER, label: '\u{1F680} breakout' }),
      trade.marketOrder({ ...ORDER, label: '\u4e70\u5165' }),
      trade.marketOrder({ ...ORDER, clOrdId: 'a\x0138=999' }),
      trade.marketOrder({ ...ORDER, positionId: 'p\x01' }),
      trade.cancelOrder({ origClOrdId: 'x\x01y' }),
      trade.replaceOrder({ origClOrdId: 'x', orderId: '\u00e9\u0142', quantity: 1 }),
      trade.orderStatus('caf\u0142'),
    ];
    for (const promise of bad) {
      const error = await promise.then(() => undefined, (reason: unknown) => reason);
      expect(error).toBeInstanceOf(CTraderFixError);
      expect((error as Error).message).toMatch(/cannot be sent in a FIX message/);
    }
    // Latin-1 beyond ASCII and "=" inside a value are legal FIX.
    const fine = await trade.marketOrder({ ...ORDER, label: 'caf\u00e9 = ok', clOrdId: 'a=b' });
    expect(fine.execType).toBe('NEW');

    await sleep(30);
    expect(server.received.map(message => `${message.msgType}:${message.seqNum}`)).toEqual(['A:1', 'D:2']);
    expect(server.of('D')[0]!.get(494)).toBe('caf\u00e9 = ok');
    expect(server.of('D')[0]!.get(11)).toBe('a=b');
    expect(seen.errors).toEqual([]);
  });

  it('from the id generator is caught by the encoder, still before a sequence number is taken', async () => {
    server = await answering();
    let n = 0;
    trade = await tradeClientFor(server, { generateId: () => (++n === 1 ? 'id\u2603' : `id${n}`) });
    const error = await trade.positions().then(() => undefined, (reason: unknown) => reason);
    expect(error).toBeInstanceOf(FixParseError);
    expect((error as Error).message).toContain('Tag 710');
    expect((await trade.marketOrder(ORDER)).execType).toBe('NEW');
    expect(server.received.map(message => `${message.msgType}:${message.seqNum}`)).toEqual(['A:1', 'D:2']);
  });

  it('in the logon options fails connect() at once with the real cause, and without showing the password', async () => {
    server = await scriptedServer();
    const cases: Array<[string, Record<string, string>]> = [
      ['password', { password: 'S3cr3t-\u4e2d' }],
      ['password', { password: 'S3cr3t-\x0135=D' }],
      ['senderCompId', { senderCompId: 'demo.br\u014dker.1' }],
      ['username', { username: '12\x0134' }],
      ['senderSubId', { senderSubId: '\u{1F600}' }],
      ['targetCompId', { targetCompId: 'c\u015aerver' }],
    ];
    for (const [name, extra] of cases) {
      const started = Date.now();
      const error = await tradeClientFor(server, { logonTimeoutMs: 5000, ...extra }).then(() => undefined, (reason: unknown) => reason);
      expect(error).toBeInstanceOf(CTraderFixError);
      expect(error).not.toBeInstanceOf(FixTimeoutError);
      expect((error as Error).message).toContain(name);
      expect((error as Error).message).toMatch(/cannot be sent in a FIX message/);
      expect(Date.now() - started).toBeLessThan(1000);
      expect(inspect(error, { depth: 8 }) + String((error as Error).stack)).not.toContain('S3cr3t');
    }
    const quoteError = await quoteClientFor(server, { password: 'x\u4e2d' }).then(() => undefined, (reason: unknown) => reason);
    expect(quoteError).toBeInstanceOf(CTraderFixError);
    await sleep(30);
    expect(server.received).toEqual([]);
  });
});

describe('a Business Message Reject', () => {
  /** Answers each order with the reject fields a test gives, then with an acceptance. */
  const rejecting = (fields: (order: import('../src/index.js').FixMessage) => Array<[number, string]>) =>
    scriptedServer((message, s) => {
      if (message.msgType !== 'D') return;
      s.send('j', [...fields(message), [380, '0'], [58, 'ORDER_NOT_FOUND:Order with clientOrderId=zzz not found.']]);
      s.send('8', accepted(message));
    });

  it('that names another id is not pinned on the order whose sequence number it carries', async () => {
    server = await rejecting(order => [[45, String(order.seqNum)], [372, 'F'], [379, 'cancel-id-of-another-connection']]);
    trade = await tradeClientFor(server);
    const seen = watch(trade);
    const report = await trade.marketOrder(ORDER);
    expect(report.execType).toBe('NEW');
    expect(seen.errors).toHaveLength(1);
    expect(seen.errors[0]).toBeInstanceOf(FixBusinessRejectError);
    expect((seen.errors[0] as FixBusinessRejectError).refId).toBe('cancel-id-of-another-connection');
  });

  it('that names our id but another message type is not pinned on the order', async () => {
    server = await rejecting(order => [[372, 'F'], [379, order.get(11)!]]);
    trade = await tradeClientFor(server);
    const seen = watch(trade);
    expect((await trade.marketOrder(ORDER)).execType).toBe('NEW');
    expect(seen.errors).toHaveLength(1);
  });

  it('without an id is matched by RefSeqNum, as long as RefMsgType agrees', async () => {
    server = await rejecting(order => [[45, String(order.seqNum)], [372, 'D']]);
    trade = await tradeClientFor(server);
    const seen = watch(trade);
    const error = await trade.marketOrder(ORDER).then(() => undefined, (reason: unknown) => reason);
    expect(error).toBeInstanceOf(FixBusinessRejectError);
    expect((error as FixBusinessRejectError).refSeqNum).toBe(2);
    expect(seen.errors).toEqual([]);
    await trade.close();

    await server.close();
    server = await rejecting(order => [[45, String(order.seqNum)], [372, 'AN']]);
    trade = await tradeClientFor(server);
    const again = watch(trade);
    expect((await trade.marketOrder(ORDER)).execType).toBe('NEW');
    expect(again.errors).toHaveLength(1);
  });

  it('with our id and no message type rejects the order, as in the documented example', async () => {
    server = await rejecting(order => [[379, order.get(11)!]]);
    trade = await tradeClientFor(server);
    const error = await trade.marketOrder({ ...ORDER, clOrdId: 'mine-1' }).then(() => undefined, (reason: unknown) => reason);
    expect(error).toBeInstanceOf(FixBusinessRejectError);
    expect((error as FixBusinessRejectError).refId).toBe('mine-1');
    expect((error as FixBusinessRejectError).text).toBe('ORDER_NOT_FOUND:Order with clientOrderId=zzz not found.');
  });
});

describe('a session Reject', () => {
  it('for another message type is not pinned on the request whose sequence number it carries', async () => {
    server = await scriptedServer((message, s) => {
      if (message.msgType !== 'D') return;
      s.send('3', [[45, String(message.seqNum)], [372, 'V'], [373, '5'], [58, 'Value is incorrect']]);
      s.send('8', accepted(message));
    });
    trade = await tradeClientFor(server);
    const seen = watch(trade);
    expect((await trade.marketOrder(ORDER)).execType).toBe('NEW');
    expect(seen.errors).toHaveLength(1);
    expect(seen.errors[0]).toBeInstanceOf(FixSessionRejectError);
  });
});
