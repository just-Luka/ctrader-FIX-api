import type { FixMessage } from '../codec/message.js';
import { compareDecimals, isDecimal } from '../codec/decimal.js';
import { Groups, Tag } from '../codec/tags.js';
import { FixFieldError } from '../errors.js';
import type {
  DepthEntry,
  ExecutionReport,
  ExecutionReportBase,
  ExecutionReportFields,
  OrderRejectedReport,
  OrderStatus,
  OrderType,
  Position,
  Side,
  SymbolInfo,
  TimeInForce,
} from './types.js';

/** Reads the dialect's application messages into typed objects. */

const SIDE: Readonly<Record<string, Side>> = { '1': 'BUY', '2': 'SELL' };
const ORDER_TYPE: Readonly<Record<string, OrderType>> = { '1': 'MARKET', '2': 'LIMIT', '3': 'STOP' };
const TIME_IN_FORCE: Readonly<Record<string, TimeInForce>> = { '1': 'GTC', '3': 'IOC', '6': 'GTD' };
const ORDER_STATUS: Readonly<Record<string, OrderStatus>> = {
  '0': 'NEW',
  '1': 'PARTIALLY_FILLED',
  '2': 'FILLED',
  '4': 'CANCELED',
  '5': 'REPLACED',
  '8': 'REJECTED',
  C: 'EXPIRED',
};

/** Symbol (55) as a number. The dialect uses numeric symbol ids. */
export function symbolIdOf(value: string): number {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id < 0 || String(id) !== value) {
    throw new FixFieldError(Tag.Symbol, `Symbol (55) is not a numeric id: ${JSON.stringify(value.slice(0, 40))}`);
  }
  return id;
}

/** A price or quantity field: returned as sent, after checking that it is decimal text. */
function decimal(message: FixMessage, tag: number): string | undefined {
  const value = message.get(tag);
  if (value === undefined) return undefined;
  if (!isDecimal(value)) {
    throw new FixFieldError(tag, `Tag ${tag} is not a decimal number: ${JSON.stringify(value.slice(0, 40))}`);
  }
  return value;
}

function put<T extends object, K extends keyof T>(target: T, key: K, value: T[K] | undefined): void {
  if (value !== undefined) target[key] = value;
}

/** Maps an Execution Report (35=8). */
export function parseExecutionReport(message: FixMessage, possDup = false): ExecutionReport {
  const rawExecType = message.require(Tag.ExecType);
  const rawOrdStatus = message.require(Tag.OrdStatus);
  const fields: ExecutionReportFields = { rawOrdStatus, possDup, raw: message };
  put(fields, 'clOrdId', message.get(Tag.ClOrdID));
  put(fields, 'origClOrdId', message.get(Tag.OrigClOrdID));
  put(fields, 'ordStatus', ORDER_STATUS[rawOrdStatus]);
  const symbol = message.get(Tag.Symbol);
  if (symbol !== undefined) fields.symbolId = symbolIdOf(symbol);
  put(fields, 'side', SIDE[message.get(Tag.Side) ?? '']);
  put(fields, 'orderQty', decimal(message, Tag.OrderQty));
  put(fields, 'leavesQty', decimal(message, Tag.LeavesQty));
  put(fields, 'cumQty', decimal(message, Tag.CumQty));
  put(fields, 'avgPx', decimal(message, Tag.AvgPx));
  put(fields, 'ordType', ORDER_TYPE[message.get(Tag.OrdType) ?? '']);
  put(fields, 'price', decimal(message, Tag.Price));
  put(fields, 'stopPrice', decimal(message, Tag.StopPx));
  put(fields, 'timeInForce', TIME_IN_FORCE[message.get(Tag.TimeInForce) ?? '']);
  put(fields, 'expireTime', message.get(Tag.ExpireTime));
  put(fields, 'transactTime', message.get(Tag.TransactTime));
  put(fields, 'text', message.get(Tag.Text));
  put(fields, 'positionId', message.get(Tag.PosMaintRptID));
  put(fields, 'label', message.get(Tag.Designation));
  put(fields, 'absoluteTp', decimal(message, Tag.AbsoluteTP));
  put(fields, 'relativeTp', decimal(message, Tag.RelativeTP));
  put(fields, 'absoluteSl', decimal(message, Tag.AbsoluteSL));
  put(fields, 'relativeSl', decimal(message, Tag.RelativeSL));
  put(fields, 'trailingSl', message.getBool(Tag.TrailingSL));
  put(fields, 'triggerMethodSl', message.get(Tag.TriggerMethodSL));
  put(fields, 'guaranteedSl', message.getBool(Tag.GuaranteedSL));

  if (rawExecType === '8') {
    // A refused order may never have been given an id, so OrderID (37) is not
    // asked of a rejection. Dropping the report would hide the refusal.
    const report: OrderRejectedReport = { ...fields, execType: 'REJECTED' };
    put(report, 'orderId', message.get(Tag.OrderID));
    put(report, 'ordRejReason', message.get(Tag.OrdRejReason));
    return report;
  }
  const base: ExecutionReportBase = { ...fields, orderId: message.require(Tag.OrderID) };

  switch (rawExecType) {
    case '0':
      return { ...base, execType: 'NEW' };
    case '4':
      return { ...base, execType: 'CANCELED' };
    case '5':
      return { ...base, execType: 'REPLACED' };
    case 'C':
      return { ...base, execType: 'EXPIRED' };
    case 'F': {
      const report: ExecutionReport = { ...base, execType: 'TRADE' };
      put(report, 'lastQty', decimal(message, Tag.LastQty));
      put(report, 'lastPx', decimal(message, Tag.LastPx));
      return report;
    }
    case 'I': {
      const report: ExecutionReport = { ...base, execType: 'ORDER_STATUS' };
      put(report, 'massStatusReqId', message.get(Tag.MassStatusReqID));
      put(report, 'totNumReports', message.getInt(Tag.TotNumReports));
      return report;
    }
    default:
      return { ...base, execType: 'UNKNOWN', rawExecType };
  }
}

/** Maps the symbols of a Security List (35=y). */
export function parseSecurityList(message: FixMessage): SymbolInfo[] {
  return message.group(Groups.Securities).map(entry => {
    const digitsText = entry.get(Tag.SymbolDigits);
    const digits = digitsText === undefined ? Number.NaN : Number(digitsText);
    return {
      id: symbolIdOf(entry.get(Tag.Symbol)!),
      name: entry.get(Tag.SymbolName) ?? '',
      digits,
    };
  });
}

/** Maps a Position Report (35=AP) with PosReqResult 0 into a position. */
export function parsePositionReport(message: FixMessage): Position {
  const longQty = decimal(message, Tag.LongQty) ?? '0';
  const shortQty = decimal(message, Tag.ShortQty) ?? '0';
  const long = compareDecimals(longQty, '0') > 0;
  const short = compareDecimals(shortQty, '0') > 0;
  const position: Position = {
    positionId: message.require(Tag.PosMaintRptID),
    symbolId: symbolIdOf(message.require(Tag.Symbol)),
    quantity: long ? longQty : shortQty,
    longQty,
    shortQty,
    raw: message,
  };
  if (long) position.side = 'BUY';
  else if (short) position.side = 'SELL';
  put(position, 'avgPrice', decimal(message, Tag.SettlPrice));
  put(position, 'absoluteTp', decimal(message, Tag.AbsoluteTP));
  put(position, 'absoluteSl', decimal(message, Tag.AbsoluteSL));
  put(position, 'trailingSl', message.getBool(Tag.TrailingSL));
  put(position, 'triggerMethodSl', message.get(Tag.TriggerMethodSL));
  put(position, 'guaranteedSl', message.getBool(Tag.GuaranteedSL));
  return position;
}

/** One entry of a market data snapshot (35=W). */
export interface SnapshotEntry {
  side: 'BID' | 'ASK';
  price: string;
  size?: string;
  id?: string;
}

/** Reads the symbol and entries of a Market Data Snapshot (35=W). Entry types other than bid and offer are skipped. */
export function parseSnapshot(message: FixMessage): { symbolId: number; entries: SnapshotEntry[] } {
  const symbolId = symbolIdOf(message.require(Tag.Symbol));
  const entries: SnapshotEntry[] = [];
  for (const group of message.group(Groups.SnapshotEntries)) {
    const type = group.get(Tag.MDEntryType);
    const price = group.get(Tag.MDEntryPx);
    if ((type !== '0' && type !== '1') || price === undefined) continue;
    if (!isDecimal(price)) {
      throw new FixFieldError(Tag.MDEntryPx, `MDEntryPx (270) is not a decimal number: ${JSON.stringify(price.slice(0, 40))}`);
    }
    const entry: SnapshotEntry = { side: type === '0' ? 'BID' : 'ASK', price };
    put(entry, 'size', group.get(Tag.MDEntrySize));
    put(entry, 'id', group.get(Tag.MDEntryID));
    entries.push(entry);
  }
  return { symbolId, entries };
}

/** One entry of an incremental refresh (35=X). */
export type IncrementalEntry =
  | { action: 'NEW'; symbolId: number; entry: DepthEntry }
  | { action: 'DELETE'; symbolId: number; id: string };

/** Reads the entries of a Market Data Incremental Refresh (35=X). */
export function parseIncremental(message: FixMessage): IncrementalEntry[] {
  const entries: IncrementalEntry[] = [];
  for (const group of message.group(Groups.IncrementalEntries)) {
    const action = group.get(Tag.MDUpdateAction);
    const id = group.get(Tag.MDEntryID);
    const symbol = group.get(Tag.Symbol);
    if (id === undefined || symbol === undefined) {
      throw new FixFieldError(Tag.MDEntryID, 'An incremental refresh entry lacks MDEntryID (278) or Symbol (55)');
    }
    const symbolId = symbolIdOf(symbol);
    if (action === '2') {
      entries.push({ action: 'DELETE', symbolId, id });
      continue;
    }
    // `0` is New. `1` (Change) is in the published dictionary but not in the
    // Rules of Engagement; it is read the same way, as a level to set.
    const type = group.get(Tag.MDEntryType);
    const price = group.get(Tag.MDEntryPx);
    if ((type !== '0' && type !== '1') || price === undefined || !isDecimal(price)) {
      throw new FixFieldError(Tag.MDEntryPx, 'A new incremental refresh entry lacks a valid MDEntryType (269) or MDEntryPx (270)');
    }
    entries.push({
      action: 'NEW',
      symbolId,
      entry: { id, side: type === '0' ? 'BID' : 'ASK', price, size: group.get(Tag.MDEntrySize) ?? '0' },
    });
  }
  return entries;
}

/** Sorts a book: bids from the highest price down, asks from the lowest price up. */
export function sortBook(entries: Iterable<DepthEntry>): { bids: DepthEntry[]; asks: DepthEntry[] } {
  const bids: DepthEntry[] = [];
  const asks: DepthEntry[] = [];
  for (const entry of entries) (entry.side === 'BID' ? bids : asks).push(entry);
  bids.sort((a, b) => compareDecimals(b.price, a.price));
  asks.sort((a, b) => compareDecimals(a.price, b.price));
  return { bids, asks };
}
