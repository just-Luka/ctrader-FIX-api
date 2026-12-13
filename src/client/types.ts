import type { FixMessage } from '../codec/message.js';

/**
 * The typed view of the dialect's application messages.
 *
 * Prices and quantities are strings holding the exact digits the server sent.
 * Convert them on purpose with `decimalToNumber` (lossy) or `decimalToScaled`
 * (exact). Times are FIX UTC timestamps as sent (`YYYYMMDD-HH:MM:SS.sss`);
 * `parseUtcTimestamp` turns one into epoch milliseconds.
 */

/** Side (54): `1` is BUY, `2` is SELL. */
export type Side = 'BUY' | 'SELL';

/** OrdType (40): `1` MARKET, `2` LIMIT, `3` STOP. */
export type OrderType = 'MARKET' | 'LIMIT' | 'STOP';

/** TimeInForce (59): `1` GTC, `3` IOC, `6` GTD. The server derives it from the order type and ExpireTime. */
export type TimeInForce = 'GTC' | 'IOC' | 'GTD';

/** OrdStatus (39): `0` NEW, `1` PARTIALLY_FILLED, `2` FILLED, `4` CANCELED, `5` REPLACED, `8` REJECTED, `C` EXPIRED. */
export type OrderStatus =
  | 'NEW'
  | 'PARTIALLY_FILLED'
  | 'FILLED'
  | 'CANCELED'
  | 'REPLACED'
  | 'REJECTED'
  | 'EXPIRED';

/** One instrument from the Security List (35=y). */
export interface SymbolInfo {
  /** FIX symbol id (55). It differs between brokers. */
  id: number;
  /** SymbolName (1007), for example `EURUSD`. */
  name: string;
  /** SymbolDigits (1008): number of decimal places in prices. */
  digits: number;
}

/** Fields every Execution Report (35=8) may carry, OrderID aside. */
export interface ExecutionReportFields {
  /** ClOrdID (11): the id the client gave the request this report answers. */
  clOrdId?: string;
  /** OrigClOrdID (41): on a cancel or replace, the id of the order it was aimed at. */
  origClOrdId?: string;
  /** OrdStatus (39) as a name, or undefined when the value is not one the documentation lists. */
  ordStatus?: OrderStatus;
  /** OrdStatus (39) exactly as sent. */
  rawOrdStatus: string;
  /** Symbol (55). */
  symbolId?: number;
  /** Side (54). */
  side?: Side;
  /** OrderQty (38). */
  orderQty?: string;
  /** LeavesQty (151): quantity still open. */
  leavesQty?: string;
  /** CumQty (14): quantity filled so far. */
  cumQty?: string;
  /** AvgPx (6): average fill price. */
  avgPx?: string;
  /** OrdType (40). */
  ordType?: OrderType;
  /** Price (44): the limit price. */
  price?: string;
  /** StopPx (99): the stop price. */
  stopPrice?: string;
  /** TimeInForce (59). */
  timeInForce?: TimeInForce;
  /** ExpireTime (126), as sent. */
  expireTime?: string;
  /** TransactTime (60), as sent. */
  transactTime?: string;
  /** Text (58): the server's explanation, unchanged. */
  text?: string;
  /** PosMaintRptID (721): the position this order belongs to. */
  positionId?: string;
  /** Designation (494): the label given with the order. */
  label?: string;
  /** AbsoluteTP (1000). */
  absoluteTp?: string;
  /** RelativeTP (1001). */
  relativeTp?: string;
  /** AbsoluteSL (1002). */
  absoluteSl?: string;
  /** RelativeSL (1003). */
  relativeSl?: string;
  /** TrailingSL (1004). */
  trailingSl?: boolean;
  /** TriggerMethodSL (1005), as sent: `1` to `4`. */
  triggerMethodSl?: string;
  /** GuaranteedSL (1006). */
  guaranteedSl?: boolean;
  /** True when the server marked the message as a possible duplicate (43=Y), which happens on a resend. */
  possDup: boolean;
  /** The whole message, for any field not mapped here. */
  raw: FixMessage;
}

/** An Execution Report about an order the server holds, and so names. */
export interface ExecutionReportBase extends ExecutionReportFields {
  /** OrderID (37): the server's id of the order. */
  orderId: string;
}

/** ExecType `0`: the order was accepted. A market order is filled by a later `TRADE` report. */
export interface OrderNewReport extends ExecutionReportBase {
  execType: 'NEW';
}

/** ExecType `F`: all or part of the order was filled. */
export interface OrderTradeReport extends ExecutionReportBase {
  execType: 'TRADE';
  /** LastQty (32): quantity of this fill. */
  lastQty?: string;
  /** LastPx (31): price of this fill. In the published dictionary; not in the Rules of Engagement table. */
  lastPx?: string;
}

/** ExecType `4`: the order was cancelled. `clOrdId` is the id of the cancel request. */
export interface OrderCanceledReport extends ExecutionReportBase {
  execType: 'CANCELED';
}

/** ExecType `5`: the order was amended. `clOrdId` is the id of the replace request. */
export interface OrderReplacedReport extends ExecutionReportBase {
  execType: 'REPLACED';
}

/** ExecType `8`: the order was refused. `text` says why. */
export interface OrderRejectedReport extends ExecutionReportFields {
  execType: 'REJECTED';
  /** OrderID (37). The only report that is read without one: a refused order may never have been given an id. */
  orderId?: string;
  /** OrdRejReason (103), as sent. */
  ordRejReason?: string;
}

/** ExecType `C`: the order reached its ExpireTime. */
export interface OrderExpiredReport extends ExecutionReportBase {
  execType: 'EXPIRED';
}

/** ExecType `I`: the current state of an order, sent in answer to a status or mass status request. */
export interface OrderStatusReport extends ExecutionReportBase {
  execType: 'ORDER_STATUS';
  /** MassStatusReqID (584) of the mass status request this answers. */
  massStatusReqId?: string;
  /** TotNumReports (911): how many reports answer that request. */
  totNumReports?: number;
}

/** An ExecType the documentation does not list. Nothing is assumed about it. */
export interface OrderUnknownReport extends ExecutionReportBase {
  execType: 'UNKNOWN';
  /** ExecType (150) exactly as sent. */
  rawExecType: string;
}

/**
 * An Execution Report (35=8), told apart by `execType`:
 *
 * | execType       | ExecType (150) | Meaning                                   |
 * |----------------|----------------|-------------------------------------------|
 * | `NEW`          | `0`            | order accepted                            |
 * | `TRADE`        | `F`            | fill or partial fill                      |
 * | `CANCELED`     | `4`            | order cancelled                           |
 * | `REPLACED`     | `5`            | order amended                             |
 * | `REJECTED`     | `8`            | order refused                             |
 * | `EXPIRED`      | `C`            | order expired                             |
 * | `ORDER_STATUS` | `I`            | answer to a status request                |
 * | `UNKNOWN`      | anything else  | not documented; see `rawExecType`         |
 */
export type ExecutionReport =
  | OrderNewReport
  | OrderTradeReport
  | OrderCanceledReport
  | OrderReplacedReport
  | OrderRejectedReport
  | OrderExpiredReport
  | OrderStatusReport
  | OrderUnknownReport;

/** One open position, from a Position Report (35=AP). */
export interface Position {
  /** PosMaintRptID (721). */
  positionId: string;
  /** Symbol (55). */
  symbolId: number;
  /** BUY when LongQty is above zero, SELL when ShortQty is; undefined when both are zero. */
  side?: Side;
  /** The open quantity: LongQty for a buy position, ShortQty for a sell position. */
  quantity: string;
  /** LongQty (704), as sent. */
  longQty: string;
  /** ShortQty (705), as sent. */
  shortQty: string;
  /** SettlPrice (730): average price of the open quantity. */
  avgPrice?: string;
  /** AbsoluteTP (1000). */
  absoluteTp?: string;
  /** AbsoluteSL (1002). */
  absoluteSl?: string;
  /** TrailingSL (1004). */
  trailingSl?: boolean;
  /** TriggerMethodSL (1005), as sent. */
  triggerMethodSl?: string;
  /** GuaranteedSL (1006). */
  guaranteedSl?: boolean;
  /** The whole message. */
  raw: FixMessage;
}

/** The best bid and ask of one symbol, from a spot subscription. */
export interface SpotEvent {
  symbolId: number;
  /** Best bid, or undefined when the server sent none. */
  bid?: string;
  /** Best ask, or undefined when the server sent none. */
  ask?: string;
  /** SendingTime (52) of the message, as sent. */
  sendingTime?: string;
  /** The whole message. */
  raw: FixMessage;
}

/** One price level of the order book. */
export interface DepthEntry {
  /** MDEntryID (278). */
  id: string;
  side: 'BID' | 'ASK';
  /** MDEntryPx (270). */
  price: string;
  /** MDEntrySize (271). */
  size: string;
}

/** The order book of one symbol after a snapshot or an update, from a depth subscription. */
export interface DepthEvent {
  symbolId: number;
  /** Bids, best (highest) first. */
  bids: DepthEntry[];
  /** Asks, best (lowest) first. */
  asks: DepthEntry[];
  /** True when this came from a full snapshot (35=W), false for an incremental update (35=X). */
  snapshot: boolean;
  /** SendingTime (52) of the message, as sent. */
  sendingTime?: string;
  /** The whole message. */
  raw: FixMessage;
}
