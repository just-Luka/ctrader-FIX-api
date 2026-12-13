import { afterEach, describe, expect, it } from 'vitest';
import * as net from 'node:net';
import { inspect } from 'node:util';
import {
  CTraderFixError,
  FixBusinessRejectError,
  FixConnectionError,
  FixInboundGapError,
  FixOrderEndedError,
  FixOrderRejectedError,
  FixOutcomeUnknownError,
  FixParseError,
  FixSessionRejectError,
  FixTimeoutError,
  type CloseInfo,
  type ExecutionReport,
  type TradeClient,
} from '../src/index.js';
import { rawFrame, sleep, waitFor } from './helpers.js';
import {
  SCRIPTED_ACCOUNT,
  accepted,
  quoteClientFor,
  scriptedServer,
  tradeClientFor,
  type ScriptedServer,
} from './scripted-server.js';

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

describe('an answer made of several messages', () => {
  const position = (request: import('../src/index.js').FixMessage, id: string, total?: string): Array<[number, string]> => [
    [55, '1'],
    [710, request.get(710)!],
    [721, id],
    ...(total === undefined ? [] : ([[727, total]] as Array<[number, string]>)),
    [728, '0'],
    [730, '1.1'],
    [702, '1'],
    [704, '1000'],
    [705, '0'],
  ];
  const status = (request: import('../src/index.js').FixMessage, orderId: string, total?: string): Array<[number, string]> => [
    [37, orderId],
    [39, '0'],
    [150, 'I'],
    [584, request.get(584)!],
    ...(total === undefined ? [] : ([[911, total]] as Array<[number, string]>)),
  ];

  it('is not passed off as complete when fewer arrive than the server announced', async () => {
    server = await scriptedServer((message, s) => {
      if (message.msgType === 'AN') for (const id of ['101', '102']) s.send('AP', position(message, id, '3'));
      if (message.msgType === 'AF') s.send('8', status(message, '5', '4'));
    });
    trade = await tradeClientFor(server, { requestTimeoutMs: 300 });

    const positions = await trade.positions().then(() => undefined, (reason: unknown) => reason);
    expect(positions).toBeInstanceOf(FixTimeoutError);
    expect((positions as FixTimeoutError).message).toMatch(/2 of 3/);
    expect(((positions as FixTimeoutError).partial as Array<{ positionId: string }>).map(item => item.positionId)).toEqual(['101', '102']);

    const orders = await trade.massStatus().then(() => undefined, (reason: unknown) => reason);
    expect(orders).toBeInstanceOf(FixTimeoutError);
    expect((orders as FixTimeoutError).message).toMatch(/1 of 4/);
    expect((orders as FixTimeoutError).partial).toHaveLength(1);
  });

  it('resolves as soon as the announced number has arrived', async () => {
    server = await scriptedServer((message, s) => {
      if (message.msgType === 'AN') for (const id of ['101', '102', '103']) s.send('AP', position(message, id, '3'));
      if (message.msgType === 'AF') for (const id of ['5', '6']) s.send('8', status(message, id, '2'));
    });
    trade = await tradeClientFor(server, { requestTimeoutMs: 2000 });
    const started = Date.now();
    expect(await trade.positions()).toHaveLength(3);
    expect(await trade.massStatus()).toHaveLength(2);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('is handed over when the wait ends, if the server never said how many to expect', async () => {
    server = await scriptedServer((message, s) => {
      if (message.msgType === 'AN') for (const id of ['101', '102']) s.send('AP', position(message, id));
      if (message.msgType === 'AF') for (const id of ['5', '6', '7']) s.send('8', status(message, id));
    });
    trade = await tradeClientFor(server, { requestTimeoutMs: 300 });
    expect((await trade.positions()).map(item => item.positionId)).toEqual(['101', '102']);
    expect(await trade.massStatus()).toHaveLength(3);
  });

  it('times out plainly when nothing arrives at all', async () => {
    server = await scriptedServer();
    trade = await tradeClientFor(server, { requestTimeoutMs: 200 });
    const error = await trade.positions().then(() => undefined, (reason: unknown) => reason);
    expect(error).toBeInstanceOf(FixTimeoutError);
    expect((error as FixTimeoutError).partial).toBeUndefined();
  });
});

describe('what settles an order request', () => {
  const report = (request: import('../src/index.js').FixMessage, execType: string, ordStatus: string): Array<[number, string]> => [
    [11, request.get(11)!],
    [37, '501'],
    [39, ordStatus],
    [150, execType],
  ];

  it.each([
    ['CANCELED', '4'],
    ['EXPIRED', 'C'],
  ])('a new order whose first report is %s is rejected with that report', async (execType, code) => {
    server = await scriptedServer((message, s) => {
      if (message.msgType === 'D') s.send('8', [...report(message, code, code), [58, 'No liquidity']]);
    });
    trade = await tradeClientFor(server);
    const seen = watch(trade);
    const error = await trade.marketOrder({ ...ORDER, clOrdId: 'mine-1' }).then(() => undefined, (reason: unknown) => reason);
    expect(error).toBeInstanceOf(FixOrderEndedError);
    const ended = error as FixOrderEndedError;
    expect(ended.report.execType).toBe(execType);
    expect(ended.clOrdId).toBe('mine-1');
    expect(ended.orderId).toBe('501');
    expect(ended.text).toBe('No liquidity');
    expect(ended.message).toContain(execType === 'CANCELED' ? 'cancelled' : 'expired');
    expect(seen.reports.map(item => item.execType)).toEqual([execType]);
    expect(seen.errors).toEqual([]);
  });

  it('a new order is settled by a fill when no acceptance came first', async () => {
    server = await scriptedServer((message, s) => {
      if (message.msgType === 'D') s.send('8', [...report(message, 'F', '2'), [32, '1000'], [31, '1.1']]);
    });
    trade = await tradeClientFor(server);
    expect((await trade.marketOrder(ORDER)).execType).toBe('TRADE');
  });

  it('a report with an ExecType nobody documented settles nothing: the outcome stays unknown', async () => {
    server = await scriptedServer((message, s) => {
      if (message.msgType === 'D') s.send('8', report(message, 'Z', '0'));
    });
    trade = await tradeClientFor(server, { requestTimeoutMs: 250 });
    const seen = watch(trade);
    const error = await trade.marketOrder(ORDER).then(() => undefined, (reason: unknown) => reason);
    expect(error).toBeInstanceOf(FixOutcomeUnknownError);
    expect(seen.reports.map(item => item.execType)).toEqual(['UNKNOWN']);
  });

  it('a cancel is settled by the CANCELED report and by no other', async () => {
    server = await scriptedServer((message, s) => {
      if (message.msgType !== 'F') return;
      // A fill that carries the id of the cancel request is not a cancel.
      s.send('8', report(message, 'F', '1'));
      if (message.get(41) === 'gets-cancelled') setTimeout(() => s.send('8', report(message, '4', '4')), 60);
    });
    trade = await tradeClientFor(server, { requestTimeoutMs: 300 });
    const seen = watch(trade);

    const cancelled = await trade.cancelOrder({ origClOrdId: 'gets-cancelled' });
    expect(cancelled.execType).toBe('CANCELED');
    expect(seen.reports.map(item => item.execType)).toEqual(['TRADE', 'CANCELED']);

    const error = await trade.cancelOrder({ origClOrdId: 'gets-filled' }).then(found => found, (reason: unknown) => reason);
    expect(error).toBeInstanceOf(FixOutcomeUnknownError);
  });

  it('a replace is settled by the REPLACED report and by no other', async () => {
    server = await scriptedServer((message, s) => {
      if (message.msgType !== 'G') return;
      s.send('8', report(message, '0', '0'));
      if (message.get(41) === 'gets-replaced') setTimeout(() => s.send('8', report(message, '5', '0')), 60);
    });
    trade = await tradeClientFor(server, { requestTimeoutMs: 300 });

    const replaced = await trade.replaceOrder({ origClOrdId: 'gets-replaced', quantity: '2000', price: '1.1' });
    expect(replaced.execType).toBe('REPLACED');

    const error = await trade
      .replaceOrder({ origClOrdId: 'never-replaced', quantity: '2000', price: '1.1' })
      .then(found => found, (reason: unknown) => reason);
    expect(error).toBeInstanceOf(FixOutcomeUnknownError);
  });

  it('a cancel or replace that the server refuses in an Execution Report is rejected', async () => {
    server = await scriptedServer((message, s) => {
      if (message.msgType === 'F' || message.msgType === 'G') s.send('8', [...report(message, '8', '8'), [58, 'ORDER_NOT_FOUND']]);
    });
    trade = await tradeClientFor(server);
    await expect(trade.cancelOrder({ origClOrdId: 'x' })).rejects.toBeInstanceOf(FixOrderRejectedError);
    await expect(trade.replaceOrder({ origClOrdId: 'x', quantity: '1' })).rejects.toBeInstanceOf(FixOrderRejectedError);
  });

  it('a rejection without an OrderID is still a rejection', async () => {
    server = await scriptedServer((message, s) => {
      if (message.msgType === 'D') s.send('8', [[11, message.get(11)!], [39, '8'], [150, '8'], [58, 'NOT_ENOUGH_MONEY']]);
    });
    trade = await tradeClientFor(server);
    const seen = watch(trade);
    const error = await trade.marketOrder(ORDER).then(() => undefined, (reason: unknown) => reason);
    expect(error).toBeInstanceOf(FixOrderRejectedError);
    expect((error as FixOrderRejectedError).text).toBe('NOT_ENOUGH_MONEY');
    expect((error as FixOrderRejectedError).orderId).toBeUndefined();
    expect(seen.errors).toEqual([]);
    expect(seen.reports).toHaveLength(1);
  });
});

describe('messages lost between the server and this client', () => {
  it('reports a report that arrived ahead of sequence and was then skipped by the server', async () => {
    server = await scriptedServer((message, s) => {
      if (message.msgType === 'D') {
        // Number 2 is never sent; the report goes out as number 3.
        s.nextSeq += 1;
        s.send('8', accepted(message));
      }
      // Asked for 2 onwards, the server covers everything with one gap fill.
      if (message.msgType === '2') s.send('4', [[123, 'Y'], [36, String(s.nextSeq)]], { seq: Number(message.get(7)), possDup: true });
    });
    trade = await tradeClientFor(server, { requestTimeoutMs: 300 });
    const seen = watch(trade);
    const error = await trade.marketOrder(ORDER).then(() => undefined, (reason: unknown) => reason);
    expect(error).toBeInstanceOf(FixOutcomeUnknownError);
    expect(seen.reports).toEqual([]);

    expect(seen.errors).toHaveLength(1);
    const lost = seen.errors[0] as FixInboundGapError;
    expect(lost).toBeInstanceOf(FixInboundGapError);
    expect(lost).toMatchObject({ why: 'not-resent', beginSeqNo: 2, endSeqNo: 3, discarded: [{ seqNum: 3, msgType: '8' }] });
    expect(lost.message).toMatch(/2 to 3/);
    expect(lost.message).toMatch(/3 \(35=8\)/);
    expect(trade.isOpen).toBe(true);
  });

  it('reports what it held back when the connection closes before the resend arrives', async () => {
    server = await scriptedServer((message, s) => {
      if (message.msgType === 'D') {
        s.nextSeq += 1;
        s.send('8', accepted(message));
      }
      if (message.msgType === '2') s.drop();
    });
    trade = await tradeClientFor(server, { reconnect: false });
    const seen = watch(trade);
    const error = await trade.marketOrder(ORDER).then(() => undefined, (reason: unknown) => reason);
    expect(error).toBeInstanceOf(FixOutcomeUnknownError);
    await waitFor(() => seen.closes.length === 1, 1000, 'the close');
    expect(seen.errors).toHaveLength(1);
    expect(seen.errors[0]).toMatchObject({ name: 'FixInboundGapError', why: 'session-ended', discarded: [{ seqNum: 3, msgType: '8' }] });
  });

  it('answers a bounded Resend Request for that range only, and gives up only the order in it', async () => {
    const orders: import('../src/index.js').FixMessage[] = [];
    server = await scriptedServer((message, s) => {
      if (message.msgType !== 'D') return;
      orders.push(message);
      if (orders.length < 3) return;
      // Asks for the first order alone, then answers the other two.
      s.send('2', [[7, String(orders[0]!.seqNum)], [16, String(orders[0]!.seqNum)]]);
      s.send('8', accepted(orders[1]!));
      s.send('8', accepted(orders[2]!));
    });
    trade = await tradeClientFor(server);
    const results = await Promise.all(
      ['a', 'b', 'c'].map(clOrdId => trade!.marketOrder({ ...ORDER, clOrdId }).then(report => report.execType, (reason: unknown) => reason)),
    );
    expect(results[0]).toBeInstanceOf(FixOutcomeUnknownError);
    expect((results[0] as FixOutcomeUnknownError).cause).toBe('not-resent');
    expect(results.slice(1)).toEqual(['NEW', 'NEW']);
    await waitFor(() => server!.of('4').length === 1, 1000, 'the gap fill');
    const fill = server.of('4')[0]!;
    expect([fill.seqNum, fill.get(123), fill.get(36)]).toEqual([2, 'Y', '3']);
  });

  it('reports a Resend Request for messages it never sent', async () => {
    server = await scriptedServer((message, s) => {
      if (message.msgType === 'AN') s.send('2', [[7, '50'], [16, '0']]);
    });
    trade = await tradeClientFor(server, { requestTimeoutMs: 200 });
    const seen = watch(trade);
    await trade.positions().catch(() => {});
    expect(seen.errors).toHaveLength(1);
    expect(seen.errors[0]!.message).toMatch(/asked for messages from number 50 on.*next number.*3/);
    expect(server.of('4')).toEqual([]);
    expect(trade.isOpen).toBe(true);
  });

  it('answers a Test Request that arrives ahead of sequence', async () => {
    server = await scriptedServer((message, s) => {
      if (message.msgType === 'AN') {
        s.nextSeq += 1;
        s.send('1', [[112, 'T1']]);
      }
    });
    trade = await tradeClientFor(server, { requestTimeoutMs: 200 });
    await trade.positions().catch(() => {});
    expect(server.of('0').map(message => message.get(112))).toEqual(['T1']);
  });
});

describe('the Logout this client sends', () => {
  it('has no Text (58), neither on close() nor when it ends the session over a sequence number', async () => {
    server = await scriptedServer((message, s) => {
      if (message.msgType === 'AN') s.send('0', [], { seq: 1 });
    });
    trade = await tradeClientFor(server, { reconnect: false });
    const seen = watch(trade);
    await trade.positions().catch(() => {});
    await waitFor(() => seen.closes.length === 1, 1000, 'the close');
    expect(seen.closes[0]).toMatchObject({ reason: 'sequence-too-low', text: 'Received MsgSeqNum 1; expected 2' });
    await waitFor(() => server!.of('5').length === 1, 1000, 'the Logout');
    expect(server.of('5')[0]!.has(58)).toBe(false);
    await server.close();

    server = await scriptedServer();
    trade = await tradeClientFor(server);
    await trade.close();
    expect(server.of('5')).toHaveLength(1);
    expect(server.of('5')[0]!.has(58)).toBe(false);
  });
});

describe('a Logon that gets no answer', () => {
  /** A server that takes the Logon and either hangs up or says nothing. */
  async function mute(hangUp: boolean): Promise<{ port: number; close(): Promise<void> }> {
    const sockets: net.Socket[] = [];
    const listener = net.createServer(socket => {
      sockets.push(socket);
      socket.on('error', () => {});
      socket.on('data', () => {
        if (hangUp) socket.destroy();
      });
    });
    await new Promise<void>(resolve => listener.listen(0, '127.0.0.1', resolve));
    return {
      port: (listener.address() as net.AddressInfo).port,
      close: () =>
        new Promise<void>(resolve => {
          sockets.forEach(socket => socket.destroy());
          listener.close(() => resolve());
        }),
    };
  }

  it.each([
    ['hangs up', true, FixConnectionError],
    ['stays silent', false, FixTimeoutError],
  ] as const)('names everything worth checking, TargetCompID included, when the server %s', async (_name, hangUp, kind) => {
    const silent = await mute(hangUp);
    try {
      const { TradeClient: Client } = await import('../src/index.js');
      const error = await Client.connect({
        host: '127.0.0.1',
        port: silent.port,
        tls: false,
        ...SCRIPTED_ACCOUNT,
        targetCompId: 'cServer',
        logonTimeoutMs: 200,
      }).then(
        client => client.close().then(() => undefined),
        (reason: unknown) => reason,
      );
      expect(error).toBeInstanceOf(kind);
      const message = (error as Error).message;
      for (const word of ['host', 'port', 'SenderCompID', 'SenderSubID', 'password', 'TargetCompID']) {
        expect(message).toContain(word);
      }
      // It says which TargetCompID was sent, and where the right one is shown.
      expect(message).toContain('"cServer"');
      expect(message).toMatch(/FIX API window/);
      expect(message).not.toContain(SCRIPTED_ACCOUNT.password);
    } finally {
      await silent.close();
    }
  });
});
