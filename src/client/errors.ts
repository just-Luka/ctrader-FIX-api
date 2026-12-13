import { FixRejectError } from '../errors.js';
import type { OrderRejectedReport } from './types.js';

/**
 * The server answered an order with an Execution Report whose ExecType is
 * Rejected (150=8). The order was not placed.
 */
export class FixOrderRejectedError extends FixRejectError {
  override name = 'FixOrderRejectedError';
  /** ClOrdID (11) of the refused order. */
  readonly clOrdId?: string;
  /** OrderID (37) the server gave the refused order. */
  readonly orderId: string;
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
