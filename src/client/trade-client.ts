import { decimalToScaled, toDecimalString, type DecimalInput } from '../codec/decimal.js';
import type { FixField, FixMessage } from '../codec/message.js';
import { MsgType, Tag } from '../codec/tags.js';
import { formatUtcTimestamp } from '../codec/time.js';
import { CTraderFixError, FixOrderCancelRejectError, FixRequestFailedError } from '../errors.js';
import { FixClient, checkFixText, settleCollected, type ClientOptions, type Collected } from './client.js';
import { FixOrderEndedError, FixOrderRejectedError } from './errors.js';
import { parseExecutionReport, parsePositionReport, symbolIdOf } from './mapping.js';
import type { ExecutionReport, OrderType, Position, Side } from './types.js';

/** What every new order needs. */
export interface OrderParams {
  /** FIX symbol id (55). */
  symbolId: number;
  side: Side;
  /**
   * OrderQty (38) in units of the symbol: above zero and no finer than 0.01.
   * Decimal text or a number. Anything else is refused before sending.
   */
  quantity: DecimalInput;
  /**
   * ClOrdID (11). Leave it out and the client's id generator makes one. Give
   * your own when you want to know the id before the order is sent, so that
   * you can ask about the order after a crash or a lost answer.
   */
  clOrdId?: string;
  /** PosMaintRptID (721): add to or reduce this position instead of opening a new one. Hedged accounts only. */
  positionId?: string;
  /** Designation (494): a free label stored with the order. */
  label?: string;
}

export interface LimitOrderParams extends OrderParams {
  /** Price (44): the worst price the order may fill at. */
  price: DecimalInput;
  /** ExpireTime (126). With it the order is Good Till Date, without it Good Till Cancel. */
  expireTime?: Date;
}

export interface StopOrderParams extends OrderParams {
  /** StopPx (99): the price that triggers the order. */
  stopPrice: DecimalInput;
  /** ExpireTime (126). With it the order is Good Till Date, without it Good Till Cancel. */
  expireTime?: Date;
}

/** Parameters of `newOrder`, the form behind `marketOrder`, `limitOrder` and `stopOrder`. */
export interface NewOrderParams extends OrderParams {
  type: OrderType;
  price?: DecimalInput;
  stopPrice?: DecimalInput;
  expireTime?: Date;
}

export interface CancelOrderParams {
  /** OrigClOrdID (41): the ClOrdID of the order to cancel. */
  origClOrdId: string;
  /** OrderID (37): the server's id of the order, when known. */
  orderId?: string;
  /** ClOrdID (11) of this cancel request. Generated when left out. */
  clOrdId?: string;
}

export interface ReplaceOrderParams {
  /** OrigClOrdID (41): the ClOrdID of the order to amend. */
  origClOrdId: string;
  /** OrderID (37): the server's id of the order. The documentation calls this the preferable way to name it. */
  orderId?: string;
  /** OrderQty (38): the quantity after the change. Required even when it stays the same. */
  quantity: DecimalInput;
  /** Price (44): new limit price. Limit orders only. */
  price?: DecimalInput;
  /** StopPx (99): new stop price. Stop orders only. */
  stopPrice?: DecimalInput;
  /** ExpireTime (126): new expiry. */
  expireTime?: Date;
  /** ClOrdID (11) of this replace request. Generated when left out. */
  clOrdId?: string;
}

type ExecutionHandler = (report: ExecutionReport) => void;

/** What an order-like request is waiting for. */
type OrderRequestKind = 'new' | 'cancel' | 'replace' | 'status';

const ORD_TYPE: Readonly<Record<OrderType, string>> = { MARKET: '1', LIMIT: '2', STOP: '3' };

/**
 * OrderQty (38) as wire text. The Rules of Engagement give it "a maximum
 * precision" of 0.01, so anything finer, and anything not above zero, is
 * refused here instead of being sent.
 */
function quantityText(value: DecimalInput): string {
  let text: string;
  let hundredths: bigint;
  try {
    text = toDecimalString(value);
  } catch {
    throw new CTraderFixError(`quantity must be a number in plain decimal notation, not ${String(value)}`);
  }
  try {
    hundredths = decimalToScaled(text, 2);
  } catch {
    throw new CTraderFixError(`quantity ${text} is finer than 0.01, the precision the server takes`);
  }
  if (hundredths <= 0n || text.startsWith('+')) {
    throw new CTraderFixError(`quantity must be above zero and written without a sign, not ${text}`);
  }
  return text;
}

function checkId(name: string, value: string): string {
  if (typeof value !== 'string' || value === '') throw new CTraderFixError(`${name} must be a non-empty string`);
  return checkFixText(name, value);
}

/**
 * The trade connection (TargetSubID `TRADE`): orders, order status and
 * positions.
 *
 * ```ts
 * const trade = await TradeClient.connect({ host, senderCompId, password });
 * trade.onExecution(report => console.log(report.execType, report.clOrdId));
 * const accepted = await trade.marketOrder({ symbolId: 1, side: 'BUY', quantity: '1000' });
 * await trade.close();
 * ```
 *
 * An order method resolves with the Execution Report that answers its
 * request, and with no other report:
 *
 * | Method                                    | Resolves on        |
 * |-------------------------------------------|--------------------|
 * | `marketOrder`, `limitOrder`, `stopOrder`  | `NEW` or `TRADE`   |
 * | `cancelOrder`                             | `CANCELED`         |
 * | `replaceOrder`                            | `REPLACED`         |
 * | `orderStatus`                             | the first report   |
 *
 * Every report, whether it settles a request or not, reaches `onExecution`;
 * that is where the fill of a market order arrives. A report that names the
 * request but says something else, such as one with an ExecType the
 * documentation does not list (`UNKNOWN`), settles nothing. The methods
 * reject with:
 *
 * - `FixOrderRejectedError`, `FixBusinessRejectError` or
 *   `FixOrderCancelRejectError` when the server refused the request;
 * - `FixOrderEndedError` when the first answer to a new order says that it
 *   was cancelled or has expired;
 * - `FixOutcomeUnknownError` when no such answer was seen. The request may
 *   have been executed. This client never sends it again by itself.
 * - `FixConnectionError` when the session was not logged on, so that nothing
 *   was sent.
 */
export class TradeClient extends FixClient {
  private readonly executionHandlers = new Set<ExecutionHandler>();

  private constructor(options: ClientOptions) {
    super('TRADE', options);
  }

  /** Connects to the trade connection and logs on. */
  static async connect(options: ClientOptions): Promise<TradeClient> {
    const client = new TradeClient(options);
    await client.open();
    return client;
  }

  /** Called for every Execution Report, including the ones that settle a request. */
  onExecution(handler: ExecutionHandler): () => void {
    this.executionHandlers.add(handler);
    return () => this.executionHandlers.delete(handler);
  }

  /** A market order. The server treats it as Immediate or Cancel. */
  marketOrder(params: OrderParams): Promise<ExecutionReport> {
    return this.newOrder({ ...params, type: 'MARKET' });
  }

  /** A limit order: Good Till Cancel, or Good Till Date when `expireTime` is given. */
  limitOrder(params: LimitOrderParams): Promise<ExecutionReport> {
    return this.newOrder({ ...params, type: 'LIMIT' });
  }

  /** A stop order: Good Till Cancel, or Good Till Date when `expireTime` is given. */
  stopOrder(params: StopOrderParams): Promise<ExecutionReport> {
    return this.newOrder({ ...params, type: 'STOP' });
  }

  /** New Order Single (35=D). */
  newOrder(params: NewOrderParams): Promise<ExecutionReport> {
    return this.attempt(() => {
      const ordType = ORD_TYPE[params.type];
      if (ordType === undefined) throw new CTraderFixError(`Unknown order type: ${String(params.type)}`);
      if (params.side !== 'BUY' && params.side !== 'SELL') {
        throw new CTraderFixError(`side must be BUY or SELL, not ${String(params.side)}`);
      }
      if (params.type === 'LIMIT' && params.price === undefined) {
        throw new CTraderFixError('A limit order needs a price');
      }
      if (params.type === 'STOP' && params.stopPrice === undefined) {
        throw new CTraderFixError('A stop order needs a stopPrice');
      }
      const clOrdId = checkId('clOrdId', params.clOrdId ?? this.nextId());
      // Field order follows the table in the Rules of Engagement. TimeInForce
      // (59) is not sent: the documentation calls it deprecated and ignored.
      const body: FixField[] = [
        [Tag.ClOrdID, clOrdId],
        [Tag.Symbol, String(symbolIdOf(String(params.symbolId)))],
        [Tag.Side, params.side === 'BUY' ? '1' : '2'],
        [Tag.TransactTime, formatUtcTimestamp(Date.now())],
        [Tag.OrderQty, quantityText(params.quantity)],
        [Tag.OrdType, ordType],
      ];
      if (params.type === 'LIMIT') body.push([Tag.Price, toDecimalString(params.price!)]);
      if (params.type === 'STOP') body.push([Tag.StopPx, toDecimalString(params.stopPrice!)]);
      if (params.expireTime !== undefined && params.type !== 'MARKET') {
        body.push([Tag.ExpireTime, formatUtcTimestamp(params.expireTime, false)]);
      }
      if (params.positionId !== undefined) body.push([Tag.PosMaintRptID, checkId('positionId', params.positionId)]);
      if (params.label !== undefined) body.push([Tag.Designation, checkId('label', params.label)]);
      return this.orderRequest('new', clOrdId, 'NewOrderSingle', MsgType.NewOrderSingle, body);
    });
  }

  /** Order Cancel Request (35=F). Resolves with the `CANCELED` report. */
  cancelOrder(params: CancelOrderParams): Promise<ExecutionReport> {
    return this.attempt(() => {
      const clOrdId = checkId('clOrdId', params.clOrdId ?? this.nextId());
      const body: FixField[] = [[Tag.OrigClOrdID, checkId('origClOrdId', params.origClOrdId)]];
      if (params.orderId !== undefined) body.push([Tag.OrderID, checkId('orderId', params.orderId)]);
      body.push([Tag.ClOrdID, clOrdId]);
      return this.orderRequest('cancel', clOrdId, 'OrderCancelRequest', MsgType.OrderCancelRequest, body);
    });
  }

  /** Order Cancel/Replace Request (35=G): changes quantity, price or expiry of a pending order. Resolves with the `REPLACED` report. */
  replaceOrder(params: ReplaceOrderParams): Promise<ExecutionReport> {
    return this.attempt(() => {
      const clOrdId = checkId('clOrdId', params.clOrdId ?? this.nextId());
      const body: FixField[] = [[Tag.OrigClOrdID, checkId('origClOrdId', params.origClOrdId)]];
      if (params.orderId !== undefined) body.push([Tag.OrderID, checkId('orderId', params.orderId)]);
      body.push([Tag.ClOrdID, clOrdId], [Tag.OrderQty, quantityText(params.quantity)]);
      if (params.price !== undefined) body.push([Tag.Price, toDecimalString(params.price)]);
      if (params.stopPrice !== undefined) body.push([Tag.StopPx, toDecimalString(params.stopPrice)]);
      if (params.expireTime !== undefined) {
        body.push([Tag.ExpireTime, formatUtcTimestamp(params.expireTime, false)]);
      }
      return this.orderRequest(
        'replace',
        clOrdId,
        'OrderCancelReplaceRequest',
        MsgType.OrderCancelReplaceRequest,
        body,
      );
    });
  }

  /**
   * Order Status Request (35=H): the current state of the order with this
   * ClOrdID. Rejects with `FixBusinessRejectError` when the server answers
   * that it finds no such order.
   *
   * After a `FixOutcomeUnknownError` this is the first call to make, and not
   * the only one. A reject here does not prove that the order was never
   * executed: it is not documented whether the server still finds an order
   * that was filled or cancelled at once. Compare `positions()` as well
   * before sending anything again.
   */
  orderStatus(clOrdId: string, side?: Side): Promise<ExecutionReport> {
    return this.attempt(() => {
      const body: FixField[] = [[Tag.ClOrdID, checkId('clOrdId', clOrdId)]];
      if (side !== undefined) body.push([Tag.Side, side === 'BUY' ? '1' : '2']);
      return this.request<ExecutionReport>({
        key: `ord:${clOrdId}`,
        refId: clOrdId,
        label: 'OrderStatusRequest',
        changesState: false,
        msgType: MsgType.OrderStatusRequest,
        body,
        data: 'status' satisfies OrderRequestKind,
      });
    });
  }

  /**
   * Order Mass Status Request (35=AF): one report per order the server holds.
   * `issuedBefore` limits it to orders created before that time.
   *
   * The documentation says the server answers with a Business Message Reject
   * when it finds no orders; this method then rejects with
   * `FixBusinessRejectError`, whose `text` is the server's own.
   *
   * Resolves once as many reports have arrived as the server announced in
   * TotNumReports (911). If fewer arrive in time, it rejects with
   * `FixTimeoutError`, whose `partial` holds them: the list is incomplete.
   * Only when no report carried a total does it resolve, at the end of the
   * wait, with what arrived.
   */
  massStatus(options: { issuedBefore?: Date } = {}): Promise<ExecutionReport[]> {
    return this.attempt(() => {
      const id = this.nextId();
      const body: FixField[] = [
        [Tag.MassStatusReqID, id],
        [Tag.MassStatusReqType, '7'],
      ];
      if (options.issuedBefore !== undefined) {
        body.push([Tag.IssueDate, formatUtcTimestamp(options.issuedBefore)]);
      }
      return this.request<ExecutionReport[]>({
        key: `mass:${id}`,
        refId: id,
        label: 'OrderMassStatusRequest',
        changesState: false,
        msgType: MsgType.OrderMassStatusRequest,
        body,
        data: { items: [] } satisfies Collected<ExecutionReport>,
        onTimeout: pending =>
          settleCollected('OrderMassStatusRequest', pending.data as Collected<ExecutionReport>, this.requestTimeoutMs),
      });
    });
  }

  /**
   * Request for Positions (35=AN): the open positions of the account, or the
   * one with `positionId`. Resolves with an empty list when there are none.
   *
   * Resolves once as many reports have arrived as the server announced in
   * TotalNumPosReports (727). If fewer arrive in time, it rejects with
   * `FixTimeoutError`, whose `partial` holds them: the list is incomplete.
   * Only when no report carried a total does it resolve, at the end of the
   * wait, with what arrived.
   */
  positions(options: { positionId?: string } = {}): Promise<Position[]> {
    return this.attempt(() => {
      const id = this.nextId();
      const body: FixField[] = [[Tag.PosReqID, id]];
      if (options.positionId !== undefined) {
        body.push([Tag.PosMaintRptID, checkId('positionId', options.positionId)]);
      }
      return this.request<Position[]>({
        key: `pos:${id}`,
        refId: id,
        label: 'RequestForPositions',
        changesState: false,
        msgType: MsgType.RequestForPositions,
        body,
        data: { items: [] } satisfies Collected<Position>,
        onTimeout: pending =>
          settleCollected('RequestForPositions', pending.data as Collected<Position>, this.requestTimeoutMs),
      });
    });
  }

  // ---------------------------------------------------------------------------

  /** Turns a thrown validation error into a rejected promise, so callers have one way to catch. */
  private attempt<T>(action: () => Promise<T>): Promise<T> {
    try {
      return action();
    } catch (error) {
      return Promise.reject(error);
    }
  }

  private orderRequest(
    kind: OrderRequestKind,
    clOrdId: string,
    label: string,
    msgType: string,
    body: FixField[],
  ): Promise<ExecutionReport> {
    return this.request<ExecutionReport>({
      key: `ord:${clOrdId}`,
      refId: clOrdId,
      label,
      changesState: true,
      msgType,
      body,
      data: kind,
    });
  }

  protected override handleMessage(message: FixMessage, possDup: boolean): boolean {
    switch (message.msgType) {
      case MsgType.ExecutionReport:
        this.handleExecutionReport(parseExecutionReport(message, possDup));
        return true;
      case MsgType.OrderCancelReject:
        this.handleCancelReject(message);
        return true;
      case MsgType.PositionReport:
        this.handlePositionReport(message);
        return true;
      default:
        return false;
    }
  }

  private handleExecutionReport(report: ExecutionReport): void {
    const massId = report.execType === 'ORDER_STATUS' ? report.massStatusReqId : report.raw.get(Tag.MassStatusReqID);
    const mass = massId === undefined ? undefined : this.pendingRequest(`mass:${massId}`);
    if (mass !== undefined) {
      const collected = mass.data as Collected<ExecutionReport>;
      collected.items.push(report);
      const total = report.raw.getInt(Tag.TotNumReports);
      if (total !== undefined) collected.total = total;
      if (collected.total !== undefined && collected.items.length >= collected.total) {
        this.resolvePending(mass.key, collected.items);
      }
    } else if (report.clOrdId !== undefined) {
      const key = `ord:${report.clOrdId}`;
      const pending = this.pendingRequest(key);
      if (pending !== undefined) this.settleOrderRequest(key, pending.data as OrderRequestKind, report);
    }
    for (const handler of [...this.executionHandlers]) this.safely(() => handler(report));
  }

  /**
   * Settles the request an Execution Report answers, if it does answer it.
   * A report that says something else about the same id settles nothing, so
   * that a caller is never told "done" by a report that does not say so. Such
   * a request ends, when nothing better arrives, as outcome unknown.
   */
  private settleOrderRequest(key: string, kind: OrderRequestKind, report: ExecutionReport): void {
    if (kind === 'status') {
      // A report from the past, sent again after a gap, says what the order
      // was, not what it is: it does not answer a status request.
      if (!report.possDup || report.execType === 'ORDER_STATUS') this.resolvePending(key, report);
      return;
    }
    if (report.execType === 'REJECTED') {
      this.rejectPending(key, new FixOrderRejectedError(report));
      return;
    }
    switch (kind) {
      case 'new':
        if (report.execType === 'NEW' || report.execType === 'TRADE') this.resolvePending(key, report);
        else if (report.execType === 'CANCELED' || report.execType === 'EXPIRED') {
          this.rejectPending(key, new FixOrderEndedError(report));
        }
        return;
      case 'cancel':
        if (report.execType === 'CANCELED') this.resolvePending(key, report);
        return;
      case 'replace':
        if (report.execType === 'REPLACED') this.resolvePending(key, report);
        return;
    }
  }

  private handleCancelReject(message: FixMessage): void {
    const fields: ConstructorParameters<typeof FixOrderCancelRejectError>[0] = {
      clOrdId: message.get(Tag.ClOrdID) ?? '',
    };
    const origClOrdId = message.get(Tag.OrigClOrdID);
    const orderId = message.get(Tag.OrderID);
    const ordStatus = message.get(Tag.OrdStatus);
    const responseTo = message.get(Tag.CxlRejResponseTo);
    const text = message.get(Tag.Text);
    if (origClOrdId !== undefined) fields.origClOrdId = origClOrdId;
    if (orderId !== undefined) fields.orderId = orderId;
    if (ordStatus !== undefined) fields.ordStatus = ordStatus;
    if (responseTo !== undefined) fields.responseTo = responseTo;
    if (text !== undefined) fields.text = text;
    const error = new FixOrderCancelRejectError(fields);
    if (!this.rejectPending(`ord:${fields.clOrdId}`, error)) this.emitError(error);
  }

  private handlePositionReport(message: FixMessage): void {
    const key = `pos:${message.get(Tag.PosReqID) ?? ''}`;
    const pending = this.pendingRequest(key);
    if (pending === undefined) {
      this.emitError(new CTraderFixError(`Position Report for an unknown request: ${message.toString()}`));
      return;
    }
    const result = message.get(Tag.PosReqResult) ?? '0';
    if (result === '2') {
      this.resolvePending(key, []);
      return;
    }
    if (result !== '0') {
      this.rejectPending(key, new FixRequestFailedError(MsgType.PositionReport, result, message.get(Tag.Text)));
      return;
    }
    const collected = pending.data as Collected<Position>;
    try {
      collected.items.push(parsePositionReport(message));
      const total = message.getInt(Tag.TotalNumPosReports);
      if (total !== undefined) collected.total = total;
    } catch (error) {
      this.rejectPending(key, error as Error);
      return;
    }
    // Without TotalNumPosReports there is no telling which report is the
    // last one: the request then settles when its wait is over.
    if (collected.total !== undefined && collected.items.length >= collected.total) {
      this.resolvePending(key, collected.items);
    }
  }
}
