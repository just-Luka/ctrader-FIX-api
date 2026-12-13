import { FixRejectError } from '../errors.js';
import type { OrderCanceledReport, OrderExpiredReport, OrderRejectedReport } from './types.js';

/**
 * The server answered an order with an Execution Report whose ExecType is
 * Rejected (150=8). The order was not placed.
 */
export class FixOrderRejectedError extends FixRejectError {
  override name = 'FixOrderRejectedError';
  /** ClOrdID (11) of the refused order. */
  readonly clOrdId?: string;
  /** OrderID (37) the server gave the refused order, when it gave one. */
  readonly orderId?: string;
  /** OrdRejReason (103), as sent. */
  readonly ordRejReason?: string;
  /** The whole report. */
  readonly report: OrderRejectedReport;

  constructor(report: OrderRejectedReport) {
    super(`Order rejected: ${report.text ?? 'no text'}`, report.text);
    this.clOrdId = report.clOrdId;
    this.orderId = report.orderId;
    this.ordRejReason = report.ordRejReason;
    this.report = report;
  }
}

/**
 * The first answer to a new order was an Execution Report saying that the
 * order is already over: cancelled (150=4) or expired (150=C). The server took
 * the order and ended it; nothing is working. Whether any part of it was
 * filled first is in the report's `cumQty`, when the server sent it.
 */
export class FixOrderEndedError extends FixRejectError {
  override name = 'FixOrderEndedError';
  /** ClOrdID (11) of the order. */
  readonly clOrdId?: string;
  /** OrderID (37) the server gave the order. */
  readonly orderId: string;
  /** The whole report. `execType` says which of the two it was. */
  readonly report: OrderCanceledReport | OrderExpiredReport;

  constructor(report: OrderCanceledReport | OrderExpiredReport) {
    super(
      `Order ${report.execType === 'CANCELED' ? 'cancelled' : 'expired'} by the server as its first answer: ${report.text ?? 'no text'}`,
      report.text,
    );
    this.clOrdId = report.clOrdId;
    this.orderId = report.orderId;
    this.report = report;
  }
}
