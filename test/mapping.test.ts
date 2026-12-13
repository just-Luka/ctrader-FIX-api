import { describe, expect, it } from 'vitest';
import {
  FixFieldError,
  FixMessage,
  decodeMessage,
  parseExecutionReport,
  parseIncremental,
  parsePositionReport,
  parseSecurityList,
  parseSnapshot,
  type ExecutionReport,
} from '../src/index.js';
import { sortBook } from '../src/client/mapping.js';
import { DOC_EXAMPLES } from './fixtures/doc-examples.js';
import { wire } from './helpers.js';

/** The documented example with this title, decoded without verification (see the fixture file). */
function example(title: string, nth = 0): FixMessage {
  const found = DOC_EXAMPLES.filter(item => item.title === title)[nth];
  if (found === undefined) throw new Error(`No documented example titled "${title}"`);
  return decodeMessage(wire(found.text), { verify: false });
}

/** The mapped report without the raw message, for whole-object comparison. */
function plain(report: ExecutionReport): Record<string, unknown> {
  const { raw: _raw, ...rest } = report;
  return rest;
}

describe('parseExecutionReport on the documented examples', () => {
  it('maps the acceptance of a market order', () => {
    expect(plain(parseExecutionReport(example('New Order Single, Market order to new position, responses', 0)))).toEqual({
      execType: 'NEW',
      orderId: '101',
      clOrdId: '876316397',
      ordStatus: 'NEW',
      rawOrdStatus: '0',
      symbolId: 1,
      side: 'BUY',
      orderQty: '10000',
      leavesQty: '10000',
      cumQty: '0',
      ordType: 'MARKET',
      timeInForce: 'IOC',
      transactTime: '20170117-10:02:14.591',
      positionId: '101',
      possDup: false,
    });
  });

  it('maps the fill of a market order, keeping the price as text', () => {
    const report = parseExecutionReport(example('New Order Single, Market order to new position, responses', 1));
    expect(report.execType).toBe('TRADE');
    expect(report.ordStatus).toBe('FILLED');
    expect(report.avgPx).toBe('1.0674');
    expect(report.cumQty).toBe('10000');
    expect(report.leavesQty).toBe('0');
    expect(report.execType === 'TRADE' && report.lastQty).toBe('10000');
    expect(typeof report.avgPx).toBe('string');
  });

  it('maps a limit order with its price and Good Till Cancel', () => {
    const report = parseExecutionReport(example('New Order Single, Limit order to existing position, response'));
    expect(report).toMatchObject({ execType: 'NEW', ordType: 'LIMIT', side: 'SELL', price: '1.07162', timeInForce: 'GTC', orderQty: '50000', positionId: '101', orderId: '104' });
    expect(report.stopPrice).toBeUndefined();
  });

  it('maps a stop order with its stop price', () => {
    const report = parseExecutionReport(example('New Order Single, Stop order to new position, response'));
    expect(report).toMatchObject({ execType: 'NEW', ordType: 'STOP', stopPrice: '1.07148', timeInForce: 'GTC', orderId: '205', positionId: '202' });
  });

  it('maps the answer to an Order Status Request, which the documentation prints with ExecType 0', () => {
    const report = parseExecutionReport(example('Order Status Request, response'));
    expect(report).toMatchObject({ execType: 'NEW', clOrdId: '876316400', orderId: '104', ordStatus: 'NEW' });
  });

  it('maps a mass status report: no ClOrdID, the request id and the total', () => {
    const report = parseExecutionReport(example('Order Mass Status Request, response'));
    expect(report).toMatchObject({ execType: 'ORDER_STATUS', massStatusReqId: 'mZzEY', totNumReports: 1, orderId: '635', price: '1.35265' });
    expect(report.clOrdId).toBeUndefined();
  });

  it('maps a cancel: ClOrdID is the cancel request, OrigClOrdID the order', () => {
    const report = parseExecutionReport(example('Order Cancel Request, response (success)'));
    expect(report).toMatchObject({ execType: 'CANCELED', ordStatus: 'CANCELED', clOrdId: 'jR8dBPcZEQa9', origClOrdId: 'n9Tm8x1AavO5', leavesQty: '100000', price: '1.499' });
  });

  it('maps a replace', () => {
    const report = parseExecutionReport(example('Order Cancel/Replace Request, response (success)'));
    expect(report).toMatchObject({ execType: 'REPLACED', ordStatus: 'NEW', clOrdId: 'Is03AvsknNYK', orderQty: '5000', price: '1.1' });
  });
});

describe('parseExecutionReport on other inputs', () => {
  const base: Array<[number, string]> = [[35, '8'], [37, '9'], [39, '8'], [150, '8']];

  it('maps a rejection with its reason code and text', () => {
    const report = parseExecutionReport(new FixMessage([...base, [11, 'x'], [58, 'NOT_ENOUGH_MONEY'], [103, '0']]));
    expect(report).toMatchObject({ execType: 'REJECTED', ordStatus: 'REJECTED', ordRejReason: '0', text: 'NOT_ENOUGH_MONEY' });
  });

  it('maps expiry and the protection fields', () => {
    const report = parseExecutionReport(new FixMessage([[35, '8'], [37, '9'], [39, 'C'], [150, 'C'], [126, '20260215-07:24:55'], [494, 'my label'], [1000, '1.2'], [1001, '15'], [1002, '1.1'], [1003, '20'], [1004, 'Y'], [1005, '2'], [1006, 'N']]));
    expect(report).toMatchObject({
      execType: 'EXPIRED',
      ordStatus: 'EXPIRED',
      expireTime: '20260215-07:24:55',
      label: 'my label',
      absoluteTp: '1.2',
      relativeTp: '15',
      absoluteSl: '1.1',
      relativeSl: '20',
      trailingSl: true,
      triggerMethodSl: '2',
      guaranteedSl: false,
    });
  });

  it('keeps an ExecType and OrdStatus it does not know instead of guessing', () => {
    const report = parseExecutionReport(new FixMessage([[35, '8'], [37, '9'], [39, 'Z'], [150, 'Q']]));
    expect(report.execType).toBe('UNKNOWN');
    expect(report.execType === 'UNKNOWN' && report.rawExecType).toBe('Q');
    expect(report.ordStatus).toBeUndefined();
    expect(report.rawOrdStatus).toBe('Z');
  });

  it('maps a rejection that names no OrderID, which only a rejection may leave out', () => {
    const report = parseExecutionReport(new FixMessage([[35, '8'], [11, 'x'], [39, '8'], [150, '8'], [58, 'NOT_ENOUGH_MONEY']]));
    expect(report).toMatchObject({ execType: 'REJECTED', clOrdId: 'x', text: 'NOT_ENOUGH_MONEY' });
    expect(report.orderId).toBeUndefined();
    expect('orderId' in report).toBe(false);
    for (const execType of ['0', '4', '5', 'C', 'F', 'I', 'Z']) {
      expect(() => parseExecutionReport(new FixMessage([[35, '8'], [39, '0'], [150, execType]]))).toThrow(FixFieldError);
    }
  });

  it('passes the possible-duplicate mark on', () => {
    expect(parseExecutionReport(new FixMessage(base), true).possDup).toBe(true);
  });

  it('throws a typed error when a required tag is missing or a number is not one', () => {
    expect(() => parseExecutionReport(new FixMessage([[35, '8'], [39, '0'], [150, '0']]))).toThrow(FixFieldError);
    expect(() => parseExecutionReport(new FixMessage([...base, [6, 'abc']]))).toThrow(/not a decimal/);
    expect(() => parseExecutionReport(new FixMessage([...base, [55, 'EURUSD']]))).toThrow(/numeric id/);
  });
});

describe('parsePositionReport', () => {
  it('maps the documented example: a sell position of 30000', () => {
    const position = parsePositionReport(example('Request for Positions, response'));
    const { raw: _raw, ...rest } = position;
    expect(rest).toEqual({ positionId: '101', symbolId: 1, side: 'SELL', quantity: '30000', longQty: '0', shortQty: '30000', avgPrice: '1.06671' });
  });

  it('maps a buy position and the protection fields', () => {
    const position = parsePositionReport(new FixMessage([[35, 'AP'], [55, '2'], [710, 'r'], [721, '7'], [727, '1'], [728, '0'], [730, '1.25'], [702, '1'], [704, '1500.5'], [705, '0'], [1000, '1.3'], [1002, '1.2'], [1004, 'N'], [1005, '1'], [1006, 'Y']]));
    expect(position).toMatchObject({ side: 'BUY', quantity: '1500.5', absoluteTp: '1.3', absoluteSl: '1.2', trailingSl: false, triggerMethodSl: '1', guaranteedSl: true });
  });
});

describe('parseSecurityList', () => {
  it('maps the documented single-symbol answer', () => {
    expect(parseSecurityList(example('Security List Request, response'))).toEqual([{ id: 39, name: 'NZDCHF', digits: 4 }]);
  });

  it('maps several symbols', () => {
    const message = new FixMessage([[35, 'y'], [146, '2'], [55, '1'], [1007, 'EURUSD'], [1008, '5'], [55, '10001'], [1007, 'US500'], [1008, '1']]);
    expect(parseSecurityList(message)).toEqual([{ id: 1, name: 'EURUSD', digits: 5 }, { id: 10001, name: 'US500', digits: 1 }]);
  });
});

describe('market data mapping', () => {
  it('reads the documented spot snapshot', () => {
    expect(parseSnapshot(example('Market Data Request, For Spots, response'))).toEqual({
      symbolId: 1,
      entries: [{ side: 'BID', price: '1.06625' }, { side: 'ASK', price: '1.0663' }],
    });
  });

  it('reads the documented depth snapshot and sorts it best first', () => {
    const { symbolId, entries } = parseSnapshot(example('Market Data Request, For Depths, responses', 0));
    expect(symbolId).toBe(1);
    expect(entries).toHaveLength(6);
    const book = sortBook(entries.map(entry => ({ id: entry.id!, side: entry.side, price: entry.price, size: entry.size! })));
    expect(book.asks.map(level => level.price)).toEqual(['1.11132', '1.11133', '1.11134']);
    expect(book.bids.map(level => level.price)).toEqual(['1.11122', '1.11121', '1.1112']);
    expect(book.bids[2]).toEqual({ id: '12', side: 'BID', price: '1.1112', size: '2000000' });
  });

  it('reads the documented incremental refresh: new levels and deletions', () => {
    const changes = parseIncremental(example('Market Data Request, For Depths, responses', 2));
    expect(changes).toHaveLength(8);
    expect(changes[0]).toEqual({ action: 'NEW', symbolId: 1, entry: { id: '7491', side: 'BID', price: '1.06897', size: '1000000' } });
    expect(changes.slice(4)).toEqual([
      { action: 'DELETE', symbolId: 1, id: '7477' },
      { action: 'DELETE', symbolId: 1, id: '7468' },
      { action: 'DELETE', symbolId: 1, id: '7467' },
      { action: 'DELETE', symbolId: 1, id: '7484' },
    ]);
  });

  it('sorts prices as decimals, not as text or floats', () => {
    const level = (id: string, side: 'BID' | 'ASK', price: string) => ({ id, side, price, size: '1' });
    const book = sortBook([level('a', 'BID', '9.5'), level('b', 'BID', '10.25'), level('c', 'BID', '10.3'), level('d', 'ASK', '100'), level('e', 'ASK', '99.999')]);
    expect(book.bids.map(entry => entry.price)).toEqual(['10.3', '10.25', '9.5']);
    expect(book.asks.map(entry => entry.price)).toEqual(['99.999', '100']);
  });

  it('rejects a new level without a price', () => {
    expect(() => parseIncremental(new FixMessage([[35, 'X'], [268, '1'], [279, '0'], [269, '0'], [278, '1'], [55, '1']]))).toThrow(FixFieldError);
  });
});
