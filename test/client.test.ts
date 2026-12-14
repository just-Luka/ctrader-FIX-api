import * as net from 'node:net';
import { inspect } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CTraderFixError,
  FixBusinessRejectError,
  FixChecksumError,
  FixConnectionError,
  FixLogonError,
  FixMarketDataRejectError,
  FixOrderCancelRejectError,
  FixOrderRejectedError,
  FixOutcomeUnknownError,
  FixSessionRejectError,
  FixTimeoutError,
  QuoteClient,
  TradeClient,
  type CloseInfo,
  type DepthEvent,
  type SpotEvent,
} from '../src/index.js';
import { DEFAULT_SIM_ACCOUNT, FixSimulator } from '../src/sim/index.js';
import { sleep, waitFor } from './helpers.js';
import { connectQuote, connectTrade, recordExecutions, simOptions } from './sim-helpers.js';

const SECOND_ACCOUNT = { senderCompId: 'demo.sim.2002', password: 'second-password' };
const LIVE_ACCOUNT = { senderCompId: 'live.sim.3003', password: 'live-password' };

let sim: FixSimulator;
const opened: Array<{ close(): Promise<void> }> = [];

/** Remembers a client so that it is closed after the test, whatever happens. */
function track<T extends { close(): Promise<void> }>(client: T): T {
  opened.push(client);
  return client;
}

async function rejection(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  throw new Error('Expected the promise to reject, but it resolved');
}

beforeEach(async () => {
  sim = await FixSimulator.start({ seed: 1, accounts: [DEFAULT_SIM_ACCOUNT, SECOND_ACCOUNT, LIVE_ACCOUNT] });
});

afterEach(async () => {
  await Promise.allSettled(opened.splice(0).map(client => client.close()));
  await sim.stop();
});

describe('logon and logout', () => {
  it('logs on to the price connection, and out again', async () => {
    const closes: CloseInfo[] = [];
    const quotes = track(await connectQuote(sim));
    quotes.onClose(info => closes.push(info));
    expect(quotes.isOpen).toBe(true);
    expect(quotes.kind).toBe('QUOTE');
    expect(quotes.environment).toBe('demo');
    expect(sim.sessionCount).toBe(1);

    const logon = sim.received('A')[0]!;
    expect(logon.get(49)).toBe('demo.sim.1001');
    expect(logon.get(56)).toBe('CSERVER');
    expect(logon.get(57)).toBe('QUOTE');
    expect(logon.get(50)).toBe('QUOTE');
    expect(logon.get(34)).toBe('1');
    expect(logon.get(98)).toBe('0');
    expect(logon.get(108)).toBe('30');
    expect(logon.get(141)).toBe('Y');
    expect(logon.get(553)).toBe('1001');
    // Header in the order of the documented Standard Header table.
    expect(logon.fields.slice(0, 9).map(field => field[0])).toEqual([8, 9, 35, 49, 56, 57, 50, 34, 52]);

    await quotes.close();
    expect(quotes.isOpen).toBe(false);
    expect(sim.received('5')).toHaveLength(1);
    await waitFor(() => sim.sessionCount === 0, 1000, 'the simulator to see the session end');
    expect(closes).toEqual([{ reason: 'logged-out', willReconnect: false }]);
  });

  it('logs on to the trade connection, and out again', async () => {
    const trade = track(await connectTrade(sim));
    expect(trade.isOpen).toBe(true);
    expect(trade.kind).toBe('TRADE');
    const logon = sim.received('A')[0]!;
    expect(logon.get(57)).toBe('TRADE');
    expect(logon.get(50)).toBe('TRADE');
    await trade.logout();
    expect(trade.isOpen).toBe(false);
    expect(sim.received('5')).toHaveLength(1);
  });

  it('rejects a wrong password with the server text, and never shows the password', async () => {
    const lines: string[] = [];
    const error = await rejection(connectTrade(sim, { password: 'not-the-password', debug: line => lines.push(line) }));
    expect(error).toBeInstanceOf(FixLogonError);
    expect((error as FixLogonError).text).toBe('InternalError: RET_INVALID_DATA');
    expect(error.message).toContain('InternalError: RET_INVALID_DATA');
    const everything = [error.message, error.stack, inspect(error), JSON.stringify(error), ...lines].join('\n');
    expect(everything).not.toContain('not-the-password');
    expect(lines.some(line => line.includes('554=***'))).toBe(true);
    expect(sim.sessionCount).toBe(0);
  });

  it('rejects an account the server does not know', async () => {
    const error = await rejection(connectQuote(sim, { senderCompId: 'demo.sim.4242' }));
    expect(error).toBeInstanceOf(FixLogonError);
  });

  it('fails with a connection error when nothing listens on the port', async () => {
    const spare = await FixSimulator.start();
    const port = spare.tradePort;
    await spare.stop();
    const error = await rejection(connectTrade(sim, { port }));
    expect(error).toBeInstanceOf(FixConnectionError);
    expect(error.message).toContain(`127.0.0.1:${port}`);
  });

  it('times out when the server accepts the socket and never answers the Logon', async () => {
    const sockets: net.Socket[] = [];
    const mute = net.createServer(socket => sockets.push(socket));
    await new Promise<void>(resolve => mute.listen(0, '127.0.0.1', resolve));
    try {
      const port = (mute.address() as net.AddressInfo).port;
      const error = await rejection(connectTrade(sim, { port, logonTimeoutMs: 150 }));
      expect(error).toBeInstanceOf(FixTimeoutError);
      expect(error.message).toContain('Logon');
    } finally {
      sockets.forEach(socket => socket.destroy());
      await new Promise(resolve => mute.close(resolve));
    }
  });

  it('says so when the server closes without answering the Logon', async () => {
    const hangUp = net.createServer(socket => socket.once('data', () => socket.destroy()));
    await new Promise<void>(resolve => hangUp.listen(0, '127.0.0.1', resolve));
    try {
      const error = await rejection(connectTrade(sim, { port: (hangUp.address() as net.AddressInfo).port }));
      expect(error).toBeInstanceOf(FixConnectionError);
      expect(error.message).toContain('closed before the server answered the Logon');
    } finally {
      await new Promise(resolve => hangUp.close(resolve));
    }
  });
});

describe('demo by default', () => {
  it('refuses a live SenderCompID unless allowLive is set', async () => {
    const error = await rejection(connectTrade(sim, LIVE_ACCOUNT));
    expect(error).toBeInstanceOf(CTraderFixError);
    expect(error.message).toContain('allowLive');
    expect(sim.received('A')).toHaveLength(0);
  });

  it('treats a SenderCompID without an environment as live', async () => {
    const error = await rejection(connectQuote(sim, { senderCompId: 'somebroker.12345' }));
    expect(error.message).toContain('allowLive');
  });

  it('connects to a live account when allowLive is true', async () => {
    const trade = track(await connectTrade(sim, { ...LIVE_ACCOUNT, allowLive: true }));
    expect(trade.environment).toBe('live');
    expect(trade.isOpen).toBe(true);
  });

  it('checks its options before opening a socket', async () => {
    for (const bad of [{ host: '' }, { senderCompId: '' }, { password: '' }, { heartbeatIntervalSec: 1.5 }]) {
      expect(await rejection(connectTrade(sim, bad))).toBeInstanceOf(CTraderFixError);
    }
  });
});

describe('symbols', () => {
  it('lists the instruments on either connection', async () => {
    const quotes = track(await connectQuote(sim));
    const trade = track(await connectTrade(sim));
    const expected = [
      { id: 1, name: 'EURUSD', digits: 5 },
      { id: 2, name: 'GBPUSD', digits: 5 },
      { id: 4, name: 'USDJPY', digits: 3 },
      { id: 41, name: 'XAUUSD', digits: 2 },
    ];
    expect(await quotes.symbols()).toEqual(expected);
    expect(await trade.symbols()).toEqual(expected);
    const request = sim.received('x')[0]!;
    expect(request.get(559)).toBe('0');
    expect(request.has(320)).toBe(true);
  });

  it('looks one instrument up by id', async () => {
    const trade = track(await connectTrade(sim));
    expect(await trade.symbol(4)).toEqual({ id: 4, name: 'USDJPY', digits: 3 });
    expect(await trade.symbol(999)).toBeUndefined();
    expect(sim.received('x')[0]!.get(55)).toBe('4');
  });
});

describe('market data', () => {
  it('streams spot prices as text and stops on unsubscribe', async () => {
    const quotes = track(await connectQuote(sim));
    const spots: SpotEvent[] = [];
    const stop = await quotes.subscribeSpots(1, spot => spots.push(spot));

    // The first price is there by the time the promise resolves.
    expect(spots).toHaveLength(1);
    expect(spots[0]).toMatchObject({ symbolId: 1, bid: '1.085', ask: '1.08503' });
    expect(typeof spots[0]!.bid).toBe('string');

    sim.setPrice(1, '1.08611', '1.08614');
    await waitFor(() => spots.length === 2, 2000, 'the second spot');
    expect(spots[1]).toMatchObject({ bid: '1.08611', ask: '1.08614' });

    const request = sim.received('V')[0]!;
    expect(request.fields.slice(9, -1)).toEqual([
      [262, request.get(262)],
      [263, '1'],
      [264, '1'],
      [265, '1'],
      [267, '2'],
      [269, '0'],
      [269, '1'],
      [146, '1'],
      [55, '1'],
    ]);

    await stop();
    await waitFor(() => sim.received('V').length === 2, 2000, 'the unsubscribe request');
    const unsubscribe = sim.received('V')[1]!;
    expect(unsubscribe.get(263)).toBe('2');
    expect(unsubscribe.get(262)).toBe(request.get(262));
    sim.setPrice(1, '1.09', '1.09003');
    await sleep(60);
    expect(spots).toHaveLength(2);
  });

  it('streams several symbols through one call', async () => {
    const quotes = track(await connectQuote(sim));
    const seen = new Map<number, SpotEvent>();
    await quotes.subscribeSpots([1, 4], spot => seen.set(spot.symbolId, spot));
    expect(seen.get(1)!.bid).toBe('1.085');
    expect(seen.get(4)!.bid).toBe('151.2');
    sim.setPrice(4, '150.001', '150.005');
    await waitFor(() => seen.get(4)!.bid === '150.001', 2000, 'the USDJPY update');
  });

  it('follows the deterministic price generator tick by tick', async () => {
    const quotes = track(await connectQuote(sim));
    const bids: string[] = [];
    await quotes.subscribeSpots(1, spot => bids.push(spot.bid!));
    const expected = [sim.price(1).bid];
    for (let i = 0; i < 20; i++) {
      const before = sim.price(1).bid;
      sim.tick();
      if (sim.price(1).bid !== before) expected.push(sim.price(1).bid);
    }
    await waitFor(() => bids.length === expected.length, 2000, 'all ticks');
    expect(bids).toEqual(expected);
    expect(expected.length).toBeGreaterThan(5);
  });

  it('keeps a sorted book for a depth subscription across snapshot and updates', async () => {
    const quotes = track(await connectQuote(sim));
    const books: DepthEvent[] = [];
    const stop = await quotes.subscribeDepth(1, book => books.push(book));
    expect(books).toHaveLength(1);
    expect(books[0]!.snapshot).toBe(true);
    expect(books[0]!.asks.map(level => [level.price, level.size])).toEqual([
      ['1.08503', '1000000'],
      ['1.08504', '2000000'],
      ['1.08505', '3000000'],
    ]);
    expect(books[0]!.bids.map(level => level.price)).toEqual(['1.085', '1.08499', '1.08498']);

    sim.setPrice(1, '1.08611', '1.08614');
    await waitFor(() => books.length === 2, 2000, 'the depth update');
    expect(books[1]!.snapshot).toBe(false);
    // The update added six levels and deleted the six old ones.
    expect(books[1]!.asks.map(level => level.price)).toEqual(['1.08614', '1.08615', '1.08616']);
    expect(books[1]!.bids.map(level => level.price)).toEqual(['1.08611', '1.0861', '1.08609']);
    expect(sim.received('V')[0]!.get(264)).toBe('0');
    await stop();
  });

  it('keeps spot and depth for the same symbol apart', async () => {
    const quotes = track(await connectQuote(sim));
    const spots: SpotEvent[] = [];
    const books: DepthEvent[] = [];
    await quotes.subscribeSpots(2, spot => spots.push(spot));
    await quotes.subscribeDepth(2, book => books.push(book));
    expect(spots).toHaveLength(1);
    expect(books).toHaveLength(1);
    sim.setPrice(2, '1.3', '1.30005');
    await waitFor(() => spots.length === 2 && books.length === 2, 2000, 'both updates');
    expect(spots[1]!.bid).toBe('1.3');
    expect(books[1]!.bids[0]!.price).toBe('1.3');
  });

  it('rejects a subscription to an unknown symbol with the server reason and text', async () => {
    const quotes = track(await connectQuote(sim));
    const error = await rejection(quotes.subscribeSpots(999, () => {}));
    expect(error).toBeInstanceOf(FixMarketDataRejectError);
    expect((error as FixMarketDataRejectError).reason).toBe('0');
    expect((error as FixMarketDataRejectError).text).toBe('INVALID_REQUEST: Symbol 999 not found');
    expect((error as FixMarketDataRejectError).mdReqId).toBe(sim.received('V')[0]!.get(262));
    // Nothing is left behind: the same symbol can be tried again.
    expect(await rejection(quotes.subscribeSpots(999, () => {}))).toBeInstanceOf(FixMarketDataRejectError);
  });

  it('leaves nothing subscribed when one symbol of several is refused', async () => {
    const quotes = track(await connectQuote(sim));
    const spots: SpotEvent[] = [];
    const error = await rejection(quotes.subscribeSpots([1, 999], spot => spots.push(spot)));
    expect(error).toBeInstanceOf(FixMarketDataRejectError);
    await waitFor(() => sim.received('V').some(message => message.get(263) === '2' && message.get(55) === '1'), 2000, 'the unsubscribe for symbol 1');
    const before = spots.length;
    sim.setPrice(1, '1.2', '1.20003');
    await sleep(60);
    expect(spots).toHaveLength(before);
  });

  it('refuses a second subscription of the same kind for a symbol', async () => {
    const quotes = track(await connectQuote(sim));
    await quotes.subscribeSpots(1, () => {});
    expect((await rejection(quotes.subscribeSpots(1, () => {}))).message).toContain('already has a spot subscription');
  });
});

describe('orders', () => {
  it('places a market order: accepted, then filled at the current ask', async () => {
    const trade = track(await connectTrade(sim));
    const reports = recordExecutions(trade);
    const ask = sim.price(1).ask;

    const accepted = await trade.marketOrder({ symbolId: 1, side: 'BUY', quantity: '10000', label: 'first order' });
    expect(accepted.execType).toBe('NEW');
    expect(accepted).toMatchObject({ ordStatus: 'NEW', side: 'BUY', orderQty: '10000', ordType: 'MARKET', timeInForce: 'IOC', leavesQty: '10000', cumQty: '0', symbolId: 1, label: 'first order' });

    const fill = await waitFor(() => reports.find(report => report.execType === 'TRADE'), 2000, 'the fill');
    expect(fill).toMatchObject({ ordStatus: 'FILLED', clOrdId: accepted.clOrdId, orderId: accepted.orderId, avgPx: ask, cumQty: '10000', leavesQty: '0', positionId: accepted.positionId });
    expect(fill.execType === 'TRADE' && fill.lastQty).toBe('10000');
    expect(reports.map(report => report.execType)).toEqual(['NEW', 'TRADE']);

    // What went over the wire, in the order of the Rules of Engagement table.
    const order = sim.received('D')[0]!;
    expect(order.fields.slice(9, -1).map(field => field[0])).toEqual([11, 55, 54, 60, 38, 40, 494]);
    expect(order.get(11)).toBe(accepted.clOrdId);
    expect(order.get(54)).toBe('1');
    expect(order.get(38)).toBe('10000');
    expect(order.get(40)).toBe('1');
    expect(order.has(59)).toBe(false);
  });

  it('fills a sell at the bid and accepts a numeric quantity', async () => {
    const trade = track(await connectTrade(sim));
    const reports = recordExecutions(trade);
    await trade.marketOrder({ symbolId: 4, side: 'SELL', quantity: 2500.5 });
    const fill = await waitFor(() => reports.find(report => report.execType === 'TRADE'), 2000, 'the fill');
    expect(fill.avgPx).toBe(sim.price(4).bid);
    expect(sim.received('D')[0]!.get(38)).toBe('2500.5');
    expect(sim.received('D')[0]!.get(54)).toBe('2');
  });

  it('rests a limit order until the market reaches its price', async () => {
    const trade = track(await connectTrade(sim));
    const reports = recordExecutions(trade);
    const accepted = await trade.limitOrder({ symbolId: 1, side: 'BUY', quantity: '5000', price: '1.08400' });
    expect(accepted).toMatchObject({ execType: 'NEW', ordType: 'LIMIT', price: '1.08400', timeInForce: 'GTC', leavesQty: '5000' });
    await sleep(40);
    expect(reports.map(report => report.execType)).toEqual(['NEW']);

    sim.setPrice(1, '1.08397', '1.08400');
    const fill = await waitFor(() => reports.find(report => report.execType === 'TRADE'), 2000, 'the fill');
    expect(fill).toMatchObject({ ordStatus: 'FILLED', avgPx: '1.084', clOrdId: accepted.clOrdId });
    expect(sim.received('D')[0]!.get(44)).toBe('1.08400');
  });

  it('rests a stop order until the market moves through its price', async () => {
    const trade = track(await connectTrade(sim));
    const reports = recordExecutions(trade);
    const accepted = await trade.stopOrder({ symbolId: 1, side: 'SELL', quantity: '5000', stopPrice: '1.08450' });
    expect(accepted).toMatchObject({ execType: 'NEW', ordType: 'STOP', stopPrice: '1.08450', timeInForce: 'GTC' });
    sim.setPrice(1, '1.08460', '1.08463'); // not there yet
    await sleep(40);
    expect(reports).toHaveLength(1);
    sim.setPrice(1, '1.08449', '1.08452');
    const fill = await waitFor(() => reports.find(report => report.execType === 'TRADE'), 2000, 'the fill');
    expect(fill.avgPx).toBe('1.08449');
    expect(sim.received('D')[0]!.get(99)).toBe('1.08450');
  });

  it('sends an expiry and gets Good Till Date back', async () => {
    const trade = track(await connectTrade(sim));
    const expireTime = new Date(Date.UTC(2031, 1, 15, 7, 24, 55));
    const accepted = await trade.limitOrder({ symbolId: 1, side: 'SELL', quantity: '1000', price: '1.2', expireTime });
    expect(accepted).toMatchObject({ timeInForce: 'GTD', expireTime: '20310215-07:24:55' });
    expect(sim.received('D')[0]!.get(126)).toBe('20310215-07:24:55');
  });

  it('expires a Good Till Date order whose time has passed', async () => {
    const trade = track(await connectTrade(sim));
    const reports = recordExecutions(trade);
    await trade.limitOrder({ symbolId: 1, side: 'SELL', quantity: '1000', price: '1.2', expireTime: new Date(Date.now() - 1000) });
    sim.tick();
    sim.setPrice(1, '1.0851', '1.08513');
    const expired = await waitFor(() => reports.find(report => report.execType === 'EXPIRED'), 2000, 'the expiry');
    expect(expired.ordStatus).toBe('EXPIRED');
  });

  it('uses the caller-supplied ClOrdID, or the injected generator', async () => {
    let n = 0;
    const trade = track(await connectTrade(sim, { generateId: () => `gen-${++n}` }));
    const own = await trade.marketOrder({ symbolId: 1, side: 'BUY', quantity: 1000, clOrdId: 'my-own-id-1' });
    expect(own.clOrdId).toBe('my-own-id-1');
    const generated = await trade.marketOrder({ symbolId: 1, side: 'BUY', quantity: 1000 });
    expect(generated.clOrdId).toBe('gen-1');
    expect(sim.received('D').map(message => message.get(11))).toEqual(['my-own-id-1', 'gen-1']);
  });

  it('refuses a ClOrdID that is still waiting for its answer', async () => {
    const trade = track(await connectTrade(sim, { requestTimeoutMs: 300 }));
    sim.faults.ignoreNext('D');
    const first = trade.marketOrder({ symbolId: 1, side: 'BUY', quantity: 1000, clOrdId: 'dup' });
    const outcome = rejection(first);
    const second = await rejection(trade.marketOrder({ symbolId: 1, side: 'BUY', quantity: 1000, clOrdId: 'dup' }));
    expect(second.message).toContain('already waiting');
    expect(await outcome).toBeInstanceOf(FixOutcomeUnknownError);
    expect(sim.received('D')).toHaveLength(1);
  });

  it('checks order parameters before sending anything', async () => {
    const trade = track(await connectTrade(sim));
    const bad = [
      trade.newOrder({ type: 'LIMIT', symbolId: 1, side: 'BUY', quantity: 1 }),
      trade.newOrder({ type: 'STOP', symbolId: 1, side: 'BUY', quantity: 1 }),
      trade.marketOrder({ symbolId: 1, side: 'HOLD' as never, quantity: 1 }),
      trade.marketOrder({ symbolId: 1.5, side: 'BUY', quantity: 1 }),
    ];
    for (const promise of bad) expect(await rejection(promise)).toBeInstanceOf(CTraderFixError);
    expect(sim.received('D')).toHaveLength(0);
  });
});

describe('order quantity', () => {
  it('must be above zero with at most two decimal places, or nothing is sent', async () => {
    const trade = track(await connectTrade(sim));
    for (const quantity of ['-5', '0', '0.00', '1.005', '0.001', '+5', 0.0000001, -1, 0, Number.NaN, '1e3', '', ' 5']) {
      const order = await rejection(trade.marketOrder({ symbolId: 1, side: 'BUY', quantity }));
      expect(order, String(quantity)).toBeInstanceOf(CTraderFixError);
      expect(order.message, String(quantity)).toMatch(/quantity/);
      const replace = await rejection(trade.replaceOrder({ origClOrdId: 'x', quantity }));
      expect(replace, String(quantity)).toBeInstanceOf(CTraderFixError);
    }
    await sleep(30);
    expect(sim.received('D')).toHaveLength(0);
    expect(sim.received('G')).toHaveLength(0);
    // No sequence number was used: the next message is number 2.
    await trade.positions();
    expect(sim.received('AN')[0]!.get(34)).toBe('2');
  });

  it('goes on the wire with the digits it was given', async () => {
    const trade = track(await connectTrade(sim));
    for (const quantity of ['0.01', '1000', 2500.5, '10.10', '7.000', 1e3]) {
      await trade.marketOrder({ symbolId: 1, side: 'BUY', quantity });
    }
    expect(sim.received('D').map(message => message.get(38))).toEqual(['0.01', '1000', '2500.5', '10.10', '7.000', '1000']);
  });
});

describe('rejected requests', () => {
  it('turns a rejected Execution Report into a typed error with the server text', async () => {
    const trade = track(await connectTrade(sim));
    const reports = recordExecutions(trade);
    sim.faults.rejectNextOrder('NOT_ENOUGH_MONEY:Not enough funds to open the position');
    const error = await rejection(trade.marketOrder({ symbolId: 1, side: 'BUY', quantity: '1000000000' }));
    expect(error).toBeInstanceOf(FixOrderRejectedError);
    const rejected = error as FixOrderRejectedError;
    expect(rejected.text).toBe('NOT_ENOUGH_MONEY:Not enough funds to open the position');
    expect(rejected.ordRejReason).toBe('0');
    expect(rejected.report.execType).toBe('REJECTED');
    expect(rejected.clOrdId).toBe(sim.received('D')[0]!.get(11));
    // The report still reaches onExecution.
    expect(reports.map(report => report.execType)).toEqual(['REJECTED']);
  });

  it('turns a Business Message Reject into a typed error with the server text', async () => {
    const trade = track(await connectTrade(sim));
    const error = await rejection(trade.marketOrder({ symbolId: 999, side: 'BUY', quantity: 1000 }));
    expect(error).toBeInstanceOf(FixBusinessRejectError);
    const reject = error as FixBusinessRejectError;
    expect(reject.text).toBe('INVALID_REQUEST: Symbol 999 not found');
    expect(reject.refId).toBe(sim.received('D')[0]!.get(11));
    expect(reject.reason).toBe('0');
  });

  it('turns a session-level Reject into a typed error, matched by sequence number', async () => {
    const trade = track(await connectTrade(sim));
    sim.faults.sessionRejectNext('D', 'Tag specified out of required order');
    const error = await rejection(trade.marketOrder({ symbolId: 1, side: 'BUY', quantity: 1000 }));
    expect(error).toBeInstanceOf(FixSessionRejectError);
    const reject = error as FixSessionRejectError;
    expect(reject.text).toBe('Tag specified out of required order');
    expect(reject.refSeqNum).toBe(sim.received('D')[0]!.seqNum);
    expect(reject.refMsgType).toBe('D');
    expect(reject.reason).toBe('5');
    // The session survives a reject.
    expect((await trade.marketOrder({ symbolId: 1, side: 'BUY', quantity: 1000 })).execType).toBe('NEW');
  });

});

describe('cancel and replace', () => {
  it('cancels a pending order', async () => {
    const trade = track(await connectTrade(sim));
    const order = await trade.limitOrder({ symbolId: 1, side: 'BUY', quantity: '100000', price: '1.0' });
    const canceled = await trade.cancelOrder({ origClOrdId: order.clOrdId! });
    expect(canceled).toMatchObject({ execType: 'CANCELED', ordStatus: 'CANCELED', origClOrdId: order.clOrdId, orderId: order.orderId, leavesQty: '100000' });
    expect(canceled.clOrdId).not.toBe(order.clOrdId);
    const request = sim.received('F')[0]!;
    expect(request.fields.slice(9, -1).map(field => field[0])).toEqual([41, 11]);
  });

  it('reports a cancel of an unknown order with the server text', async () => {
    const trade = track(await connectTrade(sim));
    const error = await rejection(trade.cancelOrder({ origClOrdId: 'n9Tm8x1AavO5' }));
    expect(error).toBeInstanceOf(FixBusinessRejectError);
    expect((error as FixBusinessRejectError).text).toBe('ORDER_NOT_FOUND:Order with clientOrderId=n9Tm8x1AavO5 not found.');
  });

  it('turns an Order Cancel Reject into a typed error', async () => {
    const trade = track(await connectTrade(sim));
    const order = await trade.limitOrder({ symbolId: 1, side: 'BUY', quantity: '1000', price: '1.0' });
    sim.faults.rejectNextCancel('Order is under execution');
    const error = await rejection(trade.cancelOrder({ origClOrdId: order.clOrdId!, orderId: order.orderId }));
    expect(error).toBeInstanceOf(FixOrderCancelRejectError);
    const reject = error as FixOrderCancelRejectError;
    expect(reject).toMatchObject({ text: 'Order is under execution', origClOrdId: order.clOrdId, orderId: order.orderId, responseTo: '1', ordStatus: '0' });
    expect(sim.received('F')[0]!.fields.slice(9, -1).map(field => field[0])).toEqual([41, 37, 11]);
  });

  it('replaces quantity and price of a pending order', async () => {
    const trade = track(await connectTrade(sim));
    const order = await trade.limitOrder({ symbolId: 1, side: 'BUY', quantity: '100000', price: '1.0' });
    const replaced = await trade.replaceOrder({ origClOrdId: order.clOrdId!, quantity: '5000', price: '0.9' });
    expect(replaced).toMatchObject({ execType: 'REPLACED', ordStatus: 'NEW', orderQty: '5000', price: '0.9', orderId: order.orderId });
    expect(sim.received('G')[0]!.fields.slice(9, -1).map(field => field[0])).toEqual([41, 11, 38, 44]);
    // The order now answers to the id of the replace request.
    const status = await trade.orderStatus(replaced.clOrdId!);
    expect(status).toMatchObject({ orderQty: '5000', price: '0.9', ordStatus: 'NEW' });
  });

  it('fills a replaced order whose new price is marketable', async () => {
    const trade = track(await connectTrade(sim));
    const reports = recordExecutions(trade);
    const order = await trade.limitOrder({ symbolId: 1, side: 'BUY', quantity: '1000', price: '1.0' });
    await trade.replaceOrder({ origClOrdId: order.clOrdId!, quantity: '1000', price: '1.2' });
    const fill = await waitFor(() => reports.find(report => report.execType === 'TRADE'), 2000, 'the fill');
    expect(fill.avgPx).toBe(sim.price(1).ask);
  });

  it('reports a replace of an unknown order with the server text', async () => {
    const trade = track(await connectTrade(sim));
    const error = await rejection(trade.replaceOrder({ origClOrdId: 'nope', orderId: '4429421711699105367', quantity: 1 }));
    expect(error).toBeInstanceOf(FixBusinessRejectError);
    expect((error as FixBusinessRejectError).text).toBe("ORDER_NOT_FOUND:Order with orderId:4429421711699105367 isn't found");
  });
});

describe('order status', () => {
  it('returns the state of one order', async () => {
    const trade = track(await connectTrade(sim));
    const reports = recordExecutions(trade);
    const order = await trade.marketOrder({ symbolId: 1, side: 'BUY', quantity: '1000' });
    await waitFor(() => reports.some(report => report.execType === 'TRADE'), 2000, 'the fill');
    const status = await trade.orderStatus(order.clOrdId!);
    expect(status).toMatchObject({ execType: 'ORDER_STATUS', ordStatus: 'FILLED', cumQty: '1000', clOrdId: order.clOrdId });
  });

  it('rejects for an order the server does not know', async () => {
    const trade = track(await connectTrade(sim));
    const error = await rejection(trade.orderStatus('never-sent'));
    expect(error).toBeInstanceOf(FixBusinessRejectError);
    expect((error as FixBusinessRejectError).text).toContain('ORDER_NOT_FOUND');
  });

  it('collects one report per pending order for a mass status request', async () => {
    const trade = track(await connectTrade(sim));
    await trade.limitOrder({ symbolId: 1, side: 'BUY', quantity: '1000', price: '1.0' });
    await trade.stopOrder({ symbolId: 2, side: 'SELL', quantity: '2000', stopPrice: '1.1' });
    await trade.marketOrder({ symbolId: 1, side: 'BUY', quantity: '500' }); // filled, so not pending
    const all = await trade.massStatus();
    expect(all).toHaveLength(2);
    expect(all.map(report => [report.execType, report.ordType, report.orderQty])).toEqual([
      ['ORDER_STATUS', 'LIMIT', '1000'],
      ['ORDER_STATUS', 'STOP', '2000'],
    ]);
    expect(all.every(report => report.execType === 'ORDER_STATUS' && report.totNumReports === 2)).toBe(true);
    const request = sim.received('AF')[0]!;
    expect(request.get(585)).toBe('7');
  });

  it('rejects a mass status request when the server finds no orders, as documented', async () => {
    const trade = track(await connectTrade(sim));
    const error = await rejection(trade.massStatus());
    expect(error).toBeInstanceOf(FixBusinessRejectError);
    expect((error as FixBusinessRejectError).refId).toBe(sim.received('AF')[0]!.get(584));
  });
});

describe('positions', () => {
  it('returns an empty list when there are none', async () => {
    const trade = track(await connectTrade(sim));
    expect(await trade.positions()).toEqual([]);
  });

  it('reports positions, adds to one, reduces it and closes it', async () => {
    const trade = track(await connectTrade(sim));
    const reports = recordExecutions(trade);
    const fills = () => reports.filter(report => report.execType === 'TRADE').length;

    const first = await trade.marketOrder({ symbolId: 1, side: 'BUY', quantity: '10000' });
    await trade.marketOrder({ symbolId: 4, side: 'SELL', quantity: '3000' });
    await waitFor(() => fills() === 2, 2000, 'two fills');
    let positions = await trade.positions();
    expect(positions.map(({ raw: _raw, ...rest }) => rest)).toEqual([
      { positionId: first.positionId, symbolId: 1, side: 'BUY', quantity: '10000', longQty: '10000', shortQty: '0', avgPrice: '1.08503' },
      { positionId: positions[1]!.positionId, symbolId: 4, side: 'SELL', quantity: '3000', longQty: '0', shortQty: '3000', avgPrice: '151.2' },
    ]);

    // Add to the first position at a different price: the average moves.
    sim.setPrice(1, '1.08700', '1.08703');
    await trade.marketOrder({ symbolId: 1, side: 'BUY', quantity: '10000', positionId: first.positionId! });
    await waitFor(() => fills() === 3, 2000, 'the third fill');
    positions = await trade.positions({ positionId: first.positionId! });
    expect(positions).toHaveLength(1);
    expect(positions[0]).toMatchObject({ quantity: '20000', avgPrice: '1.08603' });
    expect(sim.received('D')[2]!.get(721)).toBe(first.positionId);

    // Sell part of it, then the rest.
    await trade.marketOrder({ symbolId: 1, side: 'SELL', quantity: '5000', positionId: first.positionId! });
    await waitFor(() => fills() === 4, 2000, 'the fourth fill');
    expect((await trade.positions({ positionId: first.positionId! }))[0]!.quantity).toBe('15000');
    await trade.marketOrder({ symbolId: 1, side: 'SELL', quantity: '15000', positionId: first.positionId! });
    await waitFor(() => fills() === 5, 2000, 'the fifth fill');
    expect(await trade.positions({ positionId: first.positionId! })).toEqual([]);
    expect(await trade.positions()).toHaveLength(1);
  });

  it('rejects an order for a position that does not exist', async () => {
    const trade = track(await connectTrade(sim));
    const error = await rejection(trade.marketOrder({ symbolId: 1, side: 'BUY', quantity: 1000, positionId: '424242' }));
    expect(error).toBeInstanceOf(FixBusinessRejectError);
    expect((error as FixBusinessRejectError).text).toContain('POSITION_NOT_FOUND');
  });
});

describe('answers that never come', () => {
  it('says the outcome of an order is unknown, not that it failed', async () => {
    const trade = track(await connectTrade(sim, { requestTimeoutMs: 150 }));
    sim.faults.ignoreNext('D');
    const error = await rejection(trade.marketOrder({ symbolId: 1, side: 'BUY', quantity: 1000, clOrdId: 'lost-answer-1' }));
    expect(error).toBeInstanceOf(FixOutcomeUnknownError);
    const unknown = error as FixOutcomeUnknownError;
    expect(unknown.cause).toBe('timeout');
    expect(unknown.clOrdId).toBe('lost-answer-1');
    expect(unknown.message).toMatch(/Outcome unknown/);
    expect(unknown.message).toMatch(/may have executed/);
    // It sends the reader to both checks, and does not let one reject stand as proof.
    expect(unknown.message).toMatch(/orderStatus\(\) and positions\(\)/);
    expect(unknown.message).toMatch(/does not prove/);
    expect(unknown.message).not.toMatch(/fail/i);
    expect(unknown).not.toBeInstanceOf(FixTimeoutError);
    // The session is still usable, and asking is how to find out.
    expect(trade.isOpen).toBe(true);
    expect(await rejection(trade.orderStatus('lost-answer-1'))).toBeInstanceOf(FixBusinessRejectError);
  });

  it('lets the caller find out what happened to an order whose answer was lost', async () => {
    const trade = track(await connectTrade(sim, { requestTimeoutMs: 150 }));
    const reports = recordExecutions(trade);
    sim.faults.silent = true; // the order is executed, the reports are never written
    const error = await rejection(trade.marketOrder({ symbolId: 1, side: 'BUY', quantity: 1000, clOrdId: 'lost-answer-2' }));
    expect(error).toBeInstanceOf(FixOutcomeUnknownError);
    expect(reports).toHaveLength(0);

    sim.faults.silent = false;
    const status = await trade.orderStatus('lost-answer-2');
    expect(status.ordStatus).toBe('FILLED');
    // The answer arrives ahead of sequence, so the missed reports were asked for again and delivered late.
    expect(reports.filter(report => report.possDup).map(report => report.execType)).toEqual(['NEW', 'TRADE', 'ORDER_STATUS']);
  });

  it('applies the same to cancel and replace requests', async () => {
    const trade = track(await connectTrade(sim, { requestTimeoutMs: 150 }));
    const order = await trade.limitOrder({ symbolId: 1, side: 'BUY', quantity: '1000', price: '1.0' });
    sim.faults.ignoreNext('F');
    sim.faults.ignoreNext('G');
    const cancel = await rejection(trade.cancelOrder({ origClOrdId: order.clOrdId! }));
    const replace = await rejection(trade.replaceOrder({ origClOrdId: order.clOrdId!, quantity: 1 }));
    expect(cancel).toBeInstanceOf(FixOutcomeUnknownError);
    expect(replace).toBeInstanceOf(FixOutcomeUnknownError);
  });

  it('reports a plain timeout for requests that change nothing', async () => {
    const trade = track(await connectTrade(sim, { requestTimeoutMs: 150 }));
    sim.faults.ignoreNext('AN');
    sim.faults.ignoreNext('x');
    sim.faults.ignoreNext('H');
    for (const promise of [trade.positions(), trade.symbols(), trade.orderStatus('x')]) {
      const error = await rejection(promise);
      expect(error).toBeInstanceOf(FixTimeoutError);
      expect(error).not.toBeInstanceOf(FixOutcomeUnknownError);
    }
  });

  it('gives up on a subscription that gets neither data nor a reject, and tells the server to stop', async () => {
    const quotes = track(await connectQuote(sim, { requestTimeoutMs: 150 }));
    sim.faults.ignoreNext('V');
    const error = await rejection(quotes.subscribeSpots(1, () => {}));
    expect(error).toBeInstanceOf(FixTimeoutError);
    await waitFor(() => sim.received('V').length === 2, 2000, 'the unsubscribe request');
    expect(sim.received('V')[1]!.get(263)).toBe('2');
  });

  it('waits for an answer that is only late', async () => {
    const trade = track(await connectTrade(sim, { requestTimeoutMs: 2000 }));
    sim.faults.delayMs = 150;
    const started = Date.now();
    const accepted = await trade.marketOrder({ symbolId: 1, side: 'BUY', quantity: 1000 });
    expect(accepted.execType).toBe('NEW');
    expect(Date.now() - started).toBeGreaterThanOrEqual(140);
  });
});

describe('a dropped connection', () => {
  it('in the middle of an order leaves the outcome unknown and resends nothing', async () => {
    const trade = track(await connectTrade(sim));
    const closes: CloseInfo[] = [];
    trade.onClose(info => closes.push(info));
    sim.faults.dropOnNext('D');
    const error = await rejection(trade.marketOrder({ symbolId: 1, side: 'BUY', quantity: 1000, clOrdId: 'cut-off-1' }));
    expect(error).toBeInstanceOf(FixOutcomeUnknownError);
    expect((error as FixOutcomeUnknownError).cause).toBe('disconnected');
    expect((error as FixOutcomeUnknownError).clOrdId).toBe('cut-off-1');
    expect(error.message).not.toMatch(/fail/i);
    expect(trade.isOpen).toBe(false);
    expect(closes).toHaveLength(1);
    expect(closes[0]).toMatchObject({ reason: 'connection-lost', willReconnect: false });

    // The trade connection does not reconnect by default. An order now is not sent at all,
    // which is a different error: nothing is in doubt.
    const later = await rejection(trade.marketOrder({ symbolId: 1, side: 'BUY', quantity: 1000 }));
    expect(later).toBeInstanceOf(FixConnectionError);
    expect(later.message).toContain('nothing was sent');
    await sleep(80);
    expect(sim.received('D')).toHaveLength(1);
    expect(sim.received('A')).toHaveLength(1);
  });

  it('fails waiting read requests with a connection error', async () => {
    const trade = track(await connectTrade(sim));
    sim.faults.dropOnNext('AN');
    const error = await rejection(trade.positions());
    expect(error).toBeInstanceOf(FixConnectionError);
    expect(error).not.toBeInstanceOf(FixOutcomeUnknownError);
  });

  it('with reconnect turned on logs the trade connection on again, and still never resends the order', async () => {
    const trade = track(await connectTrade(sim, { reconnect: { initialDelayMs: 20, maxDelayMs: 40, jitter: 0 } }));
    let reconnected = 0;
    const closes: CloseInfo[] = [];
    trade.onReconnect(() => (reconnected += 1));
    trade.onClose(info => closes.push(info));
    sim.faults.dropOnNext('D');
    const error = await rejection(trade.marketOrder({ symbolId: 1, side: 'BUY', quantity: 1000, clOrdId: 'cut-off-2' }));
    expect(error).toBeInstanceOf(FixOutcomeUnknownError);
    expect(closes[0]).toMatchObject({ reason: 'connection-lost', willReconnect: true });

    await waitFor(() => reconnected === 1, 3000, 'the reconnect');
    expect(trade.isOpen).toBe(true);
    expect(sim.received('A')).toHaveLength(2);
    expect(sim.received('A')[1]!.get(34)).toBe('1'); // sequence numbers start again
    await sleep(80);
    expect(sim.received('D')).toHaveLength(1);
    // The caller decides what to do: here the server never executed it.
    expect(await rejection(trade.orderStatus('cut-off-2'))).toBeInstanceOf(FixBusinessRejectError);
    expect(await trade.positions()).toEqual([]);
  });

  it('on the price connection reconnects by default and renews the subscriptions', async () => {
    const quotes = track(await connectQuote(sim, { reconnect: { initialDelayMs: 20, maxDelayMs: 40, jitter: 0 } }));
    const spots: SpotEvent[] = [];
    const books: DepthEvent[] = [];
    let reconnected = 0;
    quotes.onReconnect(() => (reconnected += 1));
    await quotes.subscribeSpots(1, spot => spots.push(spot));
    await quotes.subscribeDepth(4, book => books.push(book));
    const firstIds = sim.received('V').map(message => message.get(262));

    sim.faults.dropConnections();
    await waitFor(() => reconnected === 1, 3000, 'the reconnect');
    await waitFor(() => spots.length === 2 && books.length === 2, 2000, 'fresh snapshots');
    expect(books[1]!.snapshot).toBe(true);
    const renewed = sim.received('V').slice(2);
    expect(renewed.map(message => [message.get(263), message.get(264), message.get(55)])).toEqual([['1', '1', '1'], ['1', '0', '4']]);
    expect(renewed.map(message => message.get(262))).not.toEqual(firstIds);

    sim.setPrice(1, '1.5', '1.50003');
    await waitFor(() => spots.length === 3, 2000, 'a price after the reconnect');
    expect(spots[2]!.bid).toBe('1.5');
  });

  it('stops reconnecting after the configured number of attempts', async () => {
    const quotes = track(await connectQuote(sim, { reconnect: { initialDelayMs: 10, maxDelayMs: 20, jitter: 0, maxAttempts: 2 }, connectTimeoutMs: 500 }));
    const closes: CloseInfo[] = [];
    quotes.onClose(info => closes.push(info));
    await sim.stop();
    await waitFor(() => closes.length === 2, 4000, 'the final close');
    expect(closes[0]).toMatchObject({ reason: 'connection-lost', willReconnect: true });
    expect(closes[1]).toMatchObject({ reason: 'connection-lost', willReconnect: false });
    expect(closes[1]!.error).toBeInstanceOf(FixConnectionError);
    expect(quotes.isOpen).toBe(false);
  });

  it('does not reconnect after close()', async () => {
    const quotes = await connectQuote(sim, { reconnect: { initialDelayMs: 10, maxDelayMs: 20, jitter: 0 } });
    await quotes.close();
    await sleep(100);
    expect(sim.received('A')).toHaveLength(1);
    expect(sim.sessionCount).toBe(0);
  });
});

describe('sequence gaps', () => {
  it('asks for a lost message again and delivers it in order', async () => {
    const trade = track(await connectTrade(sim));
    const reports = recordExecutions(trade);
    sim.faults.loseNextMessage(); // the acceptance report gets its number but is never written
    const accepted = await trade.marketOrder({ symbolId: 1, side: 'BUY', quantity: 1000 });
    expect(accepted.execType).toBe('NEW');
    expect(accepted.possDup).toBe(true);
    await waitFor(() => reports.length === 2, 2000, 'both reports');
    expect(reports.map(report => [report.execType, report.possDup])).toEqual([['NEW', true], ['TRADE', true]]);

    const resend = sim.received('2');
    expect(resend).toHaveLength(1);
    expect(resend[0]!.get(7)).toBe('2'); // the Logon answer was 1
    expect(resend[0]!.get(16)).toBe('0');
    // Afterwards the session carries on normally.
    expect(await trade.positions()).toHaveLength(1);
  });

  it('follows a gap fill when the server has nothing to resend for a number', async () => {
    const trade = track(await connectTrade(sim));
    sim.faults.skipSequenceNumber();
    expect(await trade.positions()).toEqual([]);
    expect(sim.received('2')).toHaveLength(1);
    const gapFill = sim.log.find(entry => entry.direction === 'out' && entry.message.msgType === '4')!.message;
    expect(gapFill.get(123)).toBe('Y');
    expect(gapFill.get(43)).toBe('Y');
    expect((await trade.symbols()).length).toBe(4);
  });

  it('recovers from a garbled frame the same way, and reports it', async () => {
    const trade = track(await connectTrade(sim));
    const reports = recordExecutions(trade);
    const problems: Error[] = [];
    trade.onError(error => problems.push(error));
    sim.faults.garbleNextFrame(); // the acceptance report arrives with a wrong CheckSum
    const accepted = await trade.marketOrder({ symbolId: 1, side: 'BUY', quantity: 1000 });
    expect(accepted.execType).toBe('NEW');
    await waitFor(() => reports.length === 2, 2000, 'both reports');
    expect(reports.map(report => report.execType)).toEqual(['NEW', 'TRADE']);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toBeInstanceOf(FixChecksumError);
    expect(sim.received('2')).toHaveLength(1);
    expect(trade.isOpen).toBe(true);
  });

  it('answers a resend request from the server with a gap fill, and marks the order as unknown', async () => {
    const trade = track(await connectTrade(sim, { requestTimeoutMs: 3000 }));
    sim.faults.ignoreNext('D');
    const pending = trade.marketOrder({ symbolId: 1, side: 'BUY', quantity: 1000, clOrdId: 'asked-again-1' });
    await waitFor(() => sim.received('D').length === 1, 2000, 'the order to arrive');
    sim.requestResend(2); // the order was message 2
    const error = await rejection(pending);
    expect(error).toBeInstanceOf(FixOutcomeUnknownError);
    expect((error as FixOutcomeUnknownError).cause).toBe('not-resent');

    await waitFor(() => sim.received('4').length === 1, 2000, 'the gap fill');
    const gapFill = sim.received('4')[0]!;
    expect(gapFill.get(34)).toBe('2');
    expect(gapFill.get(43)).toBe('Y');
    expect(gapFill.get(123)).toBe('Y');
    expect(gapFill.get(36)).toBe('3');
    expect(gapFill.has(122)).toBe(true);
    expect(sim.received('D')).toHaveLength(1);
    // Numbering continues where it was.
    expect(await trade.positions()).toEqual([]);
    expect(sim.received('AN')[0]!.get(34)).toBe('3');
  });
});

describe('heartbeats and silence', () => {
  it('sends heartbeats, then a test request when the server goes quiet, then disconnects', async () => {
    const trade = track(await connectTrade(sim, { heartbeatIntervalSec: 1 }));
    const closes: CloseInfo[] = [];
    trade.onClose(info => closes.push(info));

    await waitFor(() => sim.received('0').length >= 1, 2500, 'a heartbeat from the client');
    expect(trade.isOpen).toBe(true);

    // The client counts silence from the last message it received, so make that moment known:
    // one answered request, and the server goes quiet before it can send anything else.
    await trade.positions();
    sim.faults.silent = true;
    const quietSince = Date.now();
    await waitFor(() => sim.received('1').length === 1, 3000, 'the test request');
    expect(sim.received('1')[0]!.get(112)).toBe('1');
    await waitFor(() => closes.length === 1, 3000, 'the disconnect');
    expect(closes[0]).toMatchObject({ reason: 'heartbeat-timeout', willReconnect: false });
    expect(trade.isOpen).toBe(false);
    // 1.2 s of silence before the test request, 1.2 s more before giving up.
    expect(Date.now() - quietSince).toBeGreaterThanOrEqual(2000);
  }, 15000);

  it('answers a test request from the server', async () => {
    const raw = await rawTestRequest();
    expect(raw).toBe(true);
  });

  /** Uses a tiny server of its own, since the simulator never sends a Test Request. */
  async function rawTestRequest(): Promise<boolean> {
    const { encodeMessage, FrameSplitter, decodeMessage } = await import('../src/index.js');
    let answered = false;
    const server = net.createServer(socket => {
      const splitter = new FrameSplitter();
      const send = (seq: number, type: string, body: Array<[number, string]>) =>
        socket.write(encodeMessage([[35, type], [34, String(seq)], [49, 'CSERVER'], [52, '20260101-00:00:00.000'], [56, 'demo.sim.1001'], ...body]));
      socket.on('data', chunk => {
        for (const result of splitter.push(chunk)) {
          if (result.kind !== 'frame') continue;
          const message = decodeMessage(result.frame);
          if (message.msgType === 'A') {
            send(1, 'A', [[98, '0'], [108, '30'], [141, 'Y']]);
            send(2, '1', [[112, 'are-you-there']]);
          } else if (message.msgType === '0' && message.get(112) === 'are-you-there') {
            answered = true;
          } else if (message.msgType === '5') {
            send(3, '5', []);
          }
        }
      });
      socket.on('error', () => {});
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const trade = track(await connectTrade(sim, { port: (server.address() as net.AddressInfo).port }));
      await waitFor(() => answered, 2000, 'the heartbeat that answers the test request');
      await trade.close();
      return answered;
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  }
});

describe('several clients', () => {
  it('serves two accounts and a price client at once without mixing them up', async () => {
    const [first, second, quotes] = await Promise.all([
      connectTrade(sim),
      connectTrade(sim, SECOND_ACCOUNT),
      connectQuote(sim, SECOND_ACCOUNT),
    ]);
    track(first);
    track(second);
    track(quotes);
    expect(sim.sessionCount).toBe(3);
    const firstReports = recordExecutions(first);
    const secondReports = recordExecutions(second);
    const spots: SpotEvent[] = [];
    await quotes.subscribeSpots(1, spot => spots.push(spot));

    const orders = await Promise.all([
      first.marketOrder({ symbolId: 1, side: 'BUY', quantity: '1000' }),
      second.marketOrder({ symbolId: 1, side: 'SELL', quantity: '7000' }),
      first.limitOrder({ symbolId: 2, side: 'BUY', quantity: '2000', price: '1.0' }),
      second.marketOrder({ symbolId: 4, side: 'BUY', quantity: '9000' }),
    ]);
    expect(orders.map(order => order.execType)).toEqual(['NEW', 'NEW', 'NEW', 'NEW']);
    await waitFor(() => firstReports.length === 3 && secondReports.length === 4, 2000, 'all reports');
    expect(firstReports.every(report => report.orderQty === '1000' || report.orderQty === '2000')).toBe(true);
    expect(secondReports.every(report => report.orderQty === '7000' || report.orderQty === '9000')).toBe(true);

    const [firstPositions, secondPositions] = await Promise.all([first.positions(), second.positions()]);
    expect(firstPositions.map(position => [position.symbolId, position.side, position.quantity])).toEqual([[1, 'BUY', '1000']]);
    expect(secondPositions.map(position => [position.symbolId, position.side, position.quantity])).toEqual([[1, 'SELL', '7000'], [4, 'BUY', '9000']]);
    expect((await first.massStatus()).length).toBe(1);
    expect(spots.length).toBeGreaterThanOrEqual(1);
  });

  it('copies execution reports to every trade connection of one account, as the documentation describes', async () => {
    const one = track(await connectTrade(sim));
    const two = track(await connectTrade(sim));
    const seenByTwo = recordExecutions(two);
    await one.marketOrder({ symbolId: 1, side: 'BUY', quantity: '1000' });
    await waitFor(() => seenByTwo.length === 2, 2000, 'the copies');
    expect(seenByTwo.map(report => report.execType)).toEqual(['NEW', 'TRADE']);
  });
});

describe('secrets', () => {
  it('masks the password in every debug line and keeps it out of printed objects', async () => {
    const lines: string[] = [];
    const trade = track(await connectTrade(sim, { debug: line => lines.push(line) }));
    await trade.marketOrder({ symbolId: 1, side: 'BUY', quantity: 1000 });
    await trade.close();
    const password = DEFAULT_SIM_ACCOUNT.password;
    expect(lines.length).toBeGreaterThan(4);
    expect(lines.filter(line => line.startsWith('> ')).some(line => line.includes('35=A|') && line.includes('554=***|'))).toBe(true);
    expect(lines.join('\n')).not.toContain(password);
    expect(inspect(trade, { depth: 8, showHidden: true })).not.toContain(password);
    expect(JSON.stringify(sim.log.map(entry => entry.message))).not.toContain(password);
    expect(inspect(sim.log, { depth: 6 })).not.toContain(password);
  });

  it('survives a debug sink and handlers that throw', async () => {
    const trade = track(await connectTrade(sim, { debug: () => { throw new Error('sink broke'); } }));
    trade.onExecution(() => { throw new Error('handler broke'); });
    const reports = recordExecutions(trade);
    await trade.marketOrder({ symbolId: 1, side: 'BUY', quantity: 1000 });
    await waitFor(() => reports.length === 2, 2000, 'both reports');
    expect(trade.isOpen).toBe(true);
  });
});

describe('after close', () => {
  it('rejects every call without sending, and rejects what was still waiting', async () => {
    const trade = await connectTrade(sim, { requestTimeoutMs: 3000 });
    sim.faults.ignoreNext('AN');
    const waiting = rejection(trade.positions());
    await sleep(20);
    await trade.close();
    expect(await waiting).toBeInstanceOf(FixConnectionError);
    expect(await rejection(trade.marketOrder({ symbolId: 1, side: 'BUY', quantity: 1 }))).toBeInstanceOf(FixConnectionError);
    expect(await rejection(trade.symbols())).toBeInstanceOf(FixConnectionError);
    await trade.close(); // closing twice is harmless
  });

  it('exposes both client classes only through connect()', () => {
    expect(typeof QuoteClient.connect).toBe('function');
    expect(typeof TradeClient.connect).toBe('function');
    expect(simOptions(sim, 'TRADE').port).toBe(sim.tradePort);
  });
});
