/** Base class for every error this package throws. */
export class CTraderFixError extends Error {
  override name = 'CTraderFixError';
}

// ---------------------------------------------------------------------------
// Codec
// ---------------------------------------------------------------------------

/**
 * A received frame or a message to be sent is not valid FIX tag=value.
 * `frameText` is the offending bytes in readable form (`|` for SOH) with the
 * password field masked; it is cut off after a few hundred characters.
 */
export class FixCodecError extends CTraderFixError {
  override name = 'FixCodecError';
  readonly frameText?: string;

  constructor(message: string, frameText?: string) {
    super(message);
    this.frameText = frameText;
  }
}

/** Bytes that are not part of any FIX message were found and skipped. */
export class FixGarbageError extends FixCodecError {
  override name = 'FixGarbageError';
  /** How many bytes were skipped. */
  readonly skippedBytes: number;

  constructor(skippedBytes: number, frameText?: string) {
    super(`Skipped ${skippedBytes} byte(s) that do not belong to a FIX message`, frameText);
    this.skippedBytes = skippedBytes;
  }
}

/** BodyLength (tag 9) does not match the real length of the message. */
export class FixBodyLengthError extends FixCodecError {
  override name = 'FixBodyLengthError';
  readonly declared: number;
  /** Real body length, when the end of the message could be found. */
  readonly actual?: number;

  constructor(declared: number, actual: number | undefined, frameText?: string) {
    super(
      actual === undefined
        ? `BodyLength ${declared} is wrong and the end of the message was not found`
        : `BodyLength is ${declared} but the body is ${actual} byte(s) long`,
      frameText,
    );
    this.declared = declared;
    this.actual = actual;
  }
}

/** CheckSum (tag 10) does not match the bytes of the message. */
export class FixChecksumError extends FixCodecError {
  override name = 'FixChecksumError';
  readonly declared: string;
  readonly computed: string;

  constructor(declared: string, computed: string, frameText?: string) {
    super(`CheckSum is ${declared} but the bytes add up to ${computed}`, frameText);
    this.declared = declared;
    this.computed = computed;
  }
}

/** The bytes are framed correctly but a field inside is malformed. */
export class FixParseError extends FixCodecError {
  override name = 'FixParseError';
  /**
   * The SessionRejectReason (373) that describes the problem, set when a
   * received message could not be read: `0` for a tag that is not a number,
   * `6` for a data field that does not match its length field.
   */
  readonly sessionRejectReason?: string;

  constructor(message: string, frameText?: string, sessionRejectReason?: string) {
    super(message, frameText);
    if (sessionRejectReason !== undefined) this.sessionRejectReason = sessionRejectReason;
  }
}

/** A required field is missing or a value cannot be read as the requested type. */
export class FixFieldError extends FixCodecError {
  override name = 'FixFieldError';
  readonly tag: number;

  constructor(tag: number, message: string) {
    super(message);
    this.tag = tag;
  }
}

// ---------------------------------------------------------------------------
// Connection and session
// ---------------------------------------------------------------------------

/** The socket is not open, failed to open, or closed while a request waited. */
export class FixConnectionError extends CTraderFixError {
  override name = 'FixConnectionError';
}

/** The server refused the Logon. `text` is what it sent in Text (tag 58). */
export class FixLogonError extends CTraderFixError {
  override name = 'FixLogonError';
  /** Text (58) of the server's Logout, unchanged. */
  readonly text?: string;

  constructor(message: string, text?: string) {
    super(message);
    this.text = text;
  }
}

/**
 * Messages from the server are lost for good. Their sequence numbers run from
 * `beginSeqNo` to `endSeqNo`.
 *
 * `why` is `not-resent` when the server answered this client's Resend Request
 * by moving past them with a Sequence Reset, and `session-ended` when the
 * session ended while the resend was still awaited.
 *
 * `discarded` lists the ones that did reach this client. They arrived ahead of
 * sequence, so they were held back for the resend and never passed on; the
 * list gives the MsgType (35) of each. An Execution Report (`8`) in it means
 * that the state of an order changed and this client did not tell you: ask
 * again with `orderStatus()`, `massStatus()` and `positions()`.
 *
 * What the other numbers in the range were is not known. A server skips
 * administrative messages such as heartbeats as a matter of course, so a
 * range with nothing in `discarded` is often harmless.
 */
export class FixInboundGapError extends CTraderFixError {
  override name = 'FixInboundGapError';
  readonly why: 'not-resent' | 'session-ended';
  readonly beginSeqNo: number;
  readonly endSeqNo: number;
  /** The messages of the range that arrived and were not passed on. */
  readonly discarded: ReadonlyArray<{ readonly seqNum: number; readonly msgType: string }>;
  /** True when more arrived than `discarded` lists. */
  readonly discardedMore: boolean;

  constructor(fields: {
    why: 'not-resent' | 'session-ended';
    beginSeqNo: number;
    endSeqNo: number;
    discarded: ReadonlyArray<{ readonly seqNum: number; readonly msgType: string }>;
    discardedMore: boolean;
  }) {
    const range =
      fields.beginSeqNo === fields.endSeqNo
        ? `message ${fields.beginSeqNo}`
        : `messages ${fields.beginSeqNo} to ${fields.endSeqNo}`;
    const cause =
      fields.why === 'not-resent'
        ? 'the server moved past them with a Sequence Reset instead of sending them again'
        : 'the session ended before the server sent them again';
    const held =
      fields.discarded.length === 0
        ? 'No message that had arrived and been held back is among them.'
        : `Received ahead of sequence and not passed on: ${fields.discarded
            .map(entry => `${entry.seqNum} (35=${entry.msgType})`)
            .join(', ')}${fields.discardedMore ? ' and more' : ''}.`;
    super(`Lost from the server, ${range}: ${cause}. ${held}`);
    this.why = fields.why;
    this.beginSeqNo = fields.beginSeqNo;
    this.endSeqNo = fields.endSeqNo;
    this.discarded = fields.discarded;
    this.discardedMore = fields.discardedMore;
  }
}

/**
 * No answer arrived in time for a request that changes nothing on the server
 * (symbols, positions, order status, a market data subscription).
 */
export class FixTimeoutError extends CTraderFixError {
  override name = 'FixTimeoutError';
  /**
   * For an answer made of several messages (positions, mass status): what
   * had arrived when the wait ended, fewer than the server announced. The
   * list is incomplete; it is here so that nothing received is thrown away.
   */
  readonly partial?: readonly unknown[];

  constructor(message: string, partial?: readonly unknown[]) {
    super(message);
    if (partial !== undefined) this.partial = partial;
  }
}

/**
 * An order, cancel or replace request was sent and no answer was seen. The
 * request was not confirmed and not refused: the server may have executed it.
 *
 * Before sending it again, ask with `orderStatus(clOrdId)` and compare
 * `positions()` with what you had. Use both: a reject from `orderStatus()`
 * says only that the server finds no order under that id now. It is not
 * proof that the order was never executed; whether an order that was filled
 * at once can still be found that way is not documented.
 */
export class FixOutcomeUnknownError extends CTraderFixError {
  override name = 'FixOutcomeUnknownError';
  /** ClOrdID (11) of the request whose outcome is unknown. */
  readonly clOrdId: string;
  /**
   * Why no answer was seen: the request timed out, the connection closed, or
   * the server asked for a resend and this client does not resend orders.
   */
  readonly cause: 'timeout' | 'disconnected' | 'not-resent';

  constructor(clOrdId: string, cause: 'timeout' | 'disconnected' | 'not-resent', detail: string) {
    super(
      `Outcome unknown for ClOrdID ${clOrdId}: ${detail}. ` +
        'The server may have executed the request. Before sending it again, check orderStatus() and positions(); ' +
          'a reject from orderStatus() alone does not prove that it was not executed.',
    );
    this.clOrdId = clOrdId;
    this.cause = cause;
  }
}

// ---------------------------------------------------------------------------
// Rejects sent by the server
// ---------------------------------------------------------------------------

/** Common shape of every reject the server can send. `text` is Text (58), unchanged. */
export class FixRejectError extends CTraderFixError {
  override name = 'FixRejectError';
  /** Text (58) exactly as the server sent it. */
  readonly text?: string;

  constructor(message: string, text?: string) {
    super(message);
    this.text = text;
  }
}

/** Session-level Reject (35=3): a message broke a session rule. */
export class FixSessionRejectError extends FixRejectError {
  override name = 'FixSessionRejectError';
  /** RefSeqNum (45): sequence number of the rejected message. */
  readonly refSeqNum?: number;
  /** RefTagID (371): the tag that caused the reject. */
  readonly refTagId?: number;
  /** RefMsgType (372). */
  readonly refMsgType?: string;
  /** SessionRejectReason (373), as sent. */
  readonly reason?: string;

  constructor(fields: {
    text?: string;
    refSeqNum?: number;
    refTagId?: number;
    refMsgType?: string;
    reason?: string;
  }) {
    super(`Session reject${fields.reason === undefined ? '' : ` (reason ${fields.reason})`}: ${fields.text ?? 'no text'}`, fields.text);
    this.refSeqNum = fields.refSeqNum;
    this.refTagId = fields.refTagId;
    this.refMsgType = fields.refMsgType;
    this.reason = fields.reason;
  }
}

/** Business Message Reject (35=j): the request was understood but refused. */
export class FixBusinessRejectError extends FixRejectError {
  override name = 'FixBusinessRejectError';
  /** BusinessRejectRefID (379): the id of the refused request. */
  readonly refId?: string;
  /** RefSeqNum (45). */
  readonly refSeqNum?: number;
  /** RefMsgType (372). */
  readonly refMsgType?: string;
  /** BusinessRejectReason (380), as sent. */
  readonly reason?: string;

  constructor(fields: {
    text?: string;
    refId?: string;
    refSeqNum?: number;
    refMsgType?: string;
    reason?: string;
  }) {
    super(`Business reject: ${fields.text ?? 'no text'}`, fields.text);
    this.refId = fields.refId;
    this.refSeqNum = fields.refSeqNum;
    this.refMsgType = fields.refMsgType;
    this.reason = fields.reason;
  }
}

/** Market Data Request Reject (35=Y). */
export class FixMarketDataRejectError extends FixRejectError {
  override name = 'FixMarketDataRejectError';
  /** MDReqID (262) of the refused request. */
  readonly mdReqId: string;
  /** MDReqRejReason (281), as sent: `0` unknown symbol, `4` unsupported SubscriptionRequestType, `5` unsupported MarketDepth. */
  readonly reason?: string;

  constructor(mdReqId: string, reason: string | undefined, text: string | undefined) {
    super(`Market data request rejected${reason === undefined ? '' : ` (reason ${reason})`}: ${text ?? 'no text'}`, text);
    this.mdReqId = mdReqId;
    this.reason = reason;
  }
}

/** Order Cancel Reject (35=9): a cancel or replace request was refused. */
export class FixOrderCancelRejectError extends FixRejectError {
  override name = 'FixOrderCancelRejectError';
  /** ClOrdID (11) of the cancel or replace request. */
  readonly clOrdId: string;
  /** OrigClOrdID (41) of the order it was aimed at. */
  readonly origClOrdId?: string;
  /** OrderID (37). */
  readonly orderId?: string;
  /** OrdStatus (39) of the order, as sent. */
  readonly ordStatus?: string;
  /** CxlRejResponseTo (434): `1` cancel request, `2` replace request. */
  readonly responseTo?: string;

  constructor(fields: {
    clOrdId: string;
    origClOrdId?: string;
    orderId?: string;
    ordStatus?: string;
    responseTo?: string;
    text?: string;
  }) {
    super(`Order cancel reject: ${fields.text ?? 'no text'}`, fields.text);
    this.clOrdId = fields.clOrdId;
    this.origClOrdId = fields.origClOrdId;
    this.orderId = fields.orderId;
    this.ordStatus = fields.ordStatus;
    this.responseTo = fields.responseTo;
  }
}

/**
 * A request other than an order got a negative result code in its own answer
 * message: a Position Report whose PosReqResult is not 0 or 2, or a Security
 * List whose SecurityRequestResult is not 0 or 2.
 */
export class FixRequestFailedError extends FixRejectError {
  override name = 'FixRequestFailedError';
  /** MsgType (35) of the answer. */
  readonly msgType: string;
  /** The result code, as sent. */
  readonly code: string;

  constructor(msgType: string, code: string, text: string | undefined) {
    super(`Request failed with result ${code} in message type ${msgType}${text ? `: ${text}` : ''}`, text);
    this.msgType = msgType;
    this.code = code;
  }
}
