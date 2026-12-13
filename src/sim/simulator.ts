import * as net from 'node:net';
import * as tls from 'node:tls';
import { compareDecimals, decimalToScaled, isDecimal, scaledToDecimal } from '../codec/decimal.js';
import { decodeMessage } from '../codec/decode.js';
import { encodeMessage } from '../codec/encode.js';
import type { FixField } from '../codec/message.js';
import { FixMessage } from '../codec/message.js';
import { FrameSplitter } from '../codec/splitter.js';
import { formatUtcTimestamp, parseUtcTimestamp } from '../codec/time.js';
import { CTraderFixError } from '../errors.js';
import { DEFAULT_SYMBOLS, Market, type SimSymbol } from './market.js';

/**
 * A stand-in for the server side of the cTrader FIX API, for tests and demos.
 * It listens on localhost on two ports, one per connection kind, and speaks
 * the dialect described in docs/protocol-notes.md.
 *
 * It shares the codec with the client and nothing else: sequence numbers,
 * logon, orders and market data are handled by the code in this file, so that
 * a mistake in the client's session logic is not mirrored here.
 *
 * It models the documented behaviour. Where the documentation is silent it
 * makes a choice, and a real server may choose differently.
 */

export interface SimAccount {
  /** SenderCompID the client logs on with, for example `demo.sim.1001`. */
  senderCompId: string;
  password: string;
  /** Username (553) expected. Defaults to the last part of `senderCompId`. */
  username?: string;
}

export interface SimulatorOptions {
  /** Accounts that may log on. Defaults to `DEFAULT_SIM_ACCOUNT`. */
  accounts?: readonly SimAccount[];
  /** Instruments and opening prices. Defaults to four common ones. */
  symbols?: readonly SimSymbol[];
  /** Seed of the price generator. The same seed gives the same prices. Defaults to 1. */
  seed?: number;
  /** Move prices every this many milliseconds. 0, the default, moves them only when `tick()` is called. */
  tickIntervalMs?: number;
  /** Address to listen on. Defaults to `127.0.0.1`. */
  host?: string;
  /** Port of the price connection. 0, the default, takes a free one. */
  quotePort?: number;
  /** Port of the trade connection. 0, the default, takes a free one. */
  tradePort?: number;
  /** Serve TLS with this key and certificate instead of plain TCP. */
  tls?: { key: string | Buffer; cert: string | Buffer };
}

/** The account the simulator accepts when none is configured. */
export const DEFAULT_SIM_ACCOUNT: Readonly<Required<SimAccount>> = {
  senderCompId: 'demo.sim.1001',
  username: '1001',
  password: 'sim-password',
};

type Kind = 'QUOTE' | 'TRADE';

/** Switches that make the simulator misbehave on purpose. */
export interface SimFaults {
  /** While true nothing is written: no answers, no prices, no heartbeats. Messages are still read and acted on. */
  silent: boolean;
  /** Every outbound message is held back this many milliseconds. */
  delayMs: number;
  /** Closes every open connection at once, without Logout. */
  dropConnections(): void;
  /** Closes the connection on which the next message of this type arrives, before acting on it. */
  dropOnNext(msgType: string): void;
  /** Reads the next message of this type and does nothing with it: no answer, no effect. */
  ignoreNext(msgType: string): void;
  /** Leaves one sequence number unused before the next outbound message. */
  skipSequenceNumber(): void;
  /** Gives the next outbound message its sequence number but does not write it. A resend can recover it. */
  loseNextMessage(): void;
  /** Writes the next outbound message with a wrong CheckSum. A resend can recover it. */
  garbleNextFrame(): void;
  /** Answers the next New Order Single with a rejected Execution Report carrying this text. */
  rejectNextOrder(text: string): void;
  /** Answers the next cancel or replace request with an Order Cancel Reject carrying this text. */
  rejectNextCancel(text: string): void;
  /** Answers the next message of this type with a session-level Reject (35=3) carrying this text. */
  sessionRejectNext(msgType: string, text: string): void;
}

interface Order {
  orderId: string;
  /** Every ClOrdID this order answers to: the original and those of replace requests. */
  clOrdIds: string[];
  symbolId: number;
  side: '1' | '2';
  type: '1' | '2' | '3';
  qty: string;
  price?: string;
  stopPx?: string;
  expireTime?: string;
  expireAt?: number;
  positionId: string;
  label?: string;
  status: '0' | '2' | '4' | '8' | 'C';
  cumQty: string;
  avgPx?: string;
  transactTime: string;
}

interface PositionState {
  id: string;
  symbolId: number;
  side: '1' | '2';
  /** Quantity scaled by 100. */
  qty: bigint;
  /** Average price scaled by 10^digits. */
  avg: bigint;
}

interface AccountState {
  account: SimAccount;
  orders: Map<string, Order>;
  byClOrdId: Map<string, Order>;
  positions: Map<string, PositionState>;
}

interface Subscription {
  symbolId: number;
  depth: boolean;
  /** Entry ids of the depth levels last sent, in the order of `Market.depth()`. */
  entryIds: string[];
}

interface Session {
  kind: Kind;
  socket: net.Socket;
  splitter: FrameSplitter;
  loggedOn: boolean;
  account: AccountState | null;
  clientCompId: string;
  clientSubId: string;
  nextIn: number;
  nextOut: number;
  heartbeatMs: number;
  lastSentAt: number;
  heartbeatTimer: ReturnType<typeof setInterval> | null;
  /** Application messages already sent, kept for resend requests. */
  sent: Map<number, { msgType: string; body: FixField[] }>;
  subscriptions: Map<string, Subscription>;
  /** Earliest time the next write may happen, to keep delayed writes in order. */
  writeAt: number;
  resendRequested: boolean;
}

const QTY_SCALE = 2;

/** One line of the simulator's message log. */
export interface SimLogEntry {
  direction: 'in' | 'out';
  kind: Kind;
  /** The message. Printing it masks the password. */
  message: FixMessage;
}

/** The message as it goes into the log: a Logon without its password. */
function withoutPassword(message: FixMessage): FixMessage {
  if (!message.has(554)) return message;
  return new FixMessage(message.fields.map(([tag, value]): FixField => (tag === 554 ? [tag, '***'] : [tag, value])));
}

export class FixSimulator {
  /** Address the simulator listens on. */
  readonly host: string;
  /** Switches for fault injection. */
  readonly faults: SimFaults;
  /** Every message read and written, in order. */
  readonly log: SimLogEntry[] = [];

  private readonly market: Market;
  // Accounts, sessions and options hold passwords. They are kept in `#`
  // fields so that printing or serialising the simulator never shows one.
  readonly #accounts = new Map<string, AccountState>();
  readonly #sessions = new Set<Session>();
  readonly #options: SimulatorOptions;
  private readonly servers: net.Server[] = [];
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private ports: Record<Kind, number> = { QUOTE: 0, TRADE: 0 };
  private orderCounter = 1000;
  private entryCounter = 5000;

  private dropOn: string[] = [];
  private ignoreOn: string[] = [];
  private skipNext = 0;
  private loseNext = 0;
  private garbleNext = 0;
  private orderRejections: string[] = [];
  private cancelRejections: string[] = [];
  private sessionRejections: Array<{ msgType: string; text: string }> = [];

  private constructor(options: SimulatorOptions) {
    this.#options = options;
    this.host = options.host ?? '127.0.0.1';
    this.market = new Market(options.symbols ?? DEFAULT_SYMBOLS, options.seed ?? 1);
    for (const account of options.accounts ?? [DEFAULT_SIM_ACCOUNT]) {
      this.#accounts.set(account.senderCompId.toLowerCase(), {
        account,
        orders: new Map(),
        byClOrdId: new Map(),
        positions: new Map(),
      });
    }
    const self = this;
    this.faults = {
      silent: false,
      delayMs: 0,
      dropConnections: () => {
        for (const session of [...self.#sessions]) session.socket.destroy();
      },
      dropOnNext: msgType => void self.dropOn.push(msgType),
      ignoreNext: msgType => void self.ignoreOn.push(msgType),
      skipSequenceNumber: () => void (self.skipNext += 1),
      loseNextMessage: () => void (self.loseNext += 1),
      garbleNextFrame: () => void (self.garbleNext += 1),
      rejectNextOrder: text => void self.orderRejections.push(text),
      rejectNextCancel: text => void self.cancelRejections.push(text),
      sessionRejectNext: (msgType, text) => void self.sessionRejections.push({ msgType, text }),
    };
  }

  /** Starts a simulator and resolves when both ports are listening. */
  static async start(options: SimulatorOptions = {}): Promise<FixSimulator> {
    const simulator = new FixSimulator(options);
    await simulator.listen('QUOTE', options.quotePort ?? 0);
    await simulator.listen('TRADE', options.tradePort ?? 0);
    const interval = options.tickIntervalMs ?? 0;
    if (interval > 0) simulator.tickTimer = setInterval(() => simulator.tick(), interval);
    return simulator;
  }

  /** Port of the price connection. */
  get quotePort(): number {
    return this.ports.QUOTE;
  }

  /** Port of the trade connection. */
  get tradePort(): number {
    return this.ports.TRADE;
  }

  /** Number of connections that are logged on. */
  get sessionCount(): number {
    let count = 0;
    for (const session of this.#sessions) if (session.loggedOn) count += 1;
    return count;
  }

  /** The messages of one type that the simulator has read. */
  received(msgType: string): FixMessage[] {
    return this.log
      .filter(entry => entry.direction === 'in' && entry.message.msgType === msgType)
      .map(entry => entry.message);
  }

  /** Current bid and ask of a symbol, as decimal text. */
  price(symbolId: number): { bid: string; ask: string } {
    return this.market.quote(symbolId);
  }

  /** Sets the price of a symbol, publishes it and lets resting orders trade against it. */
  setPrice(symbolId: number, bid: string, ask: string): void {
    this.market.setPrice(symbolId, bid, ask);
    this.afterPriceChange([symbolId]);
  }

  /** Moves every price one step of the seeded random walk and publishes the changes. */
  tick(): void {
    this.afterPriceChange(this.market.tick());
  }

  /**
   * Sends a Resend Request from `beginSeqNo` on every trade connection, as a
   * server would after missing messages.
   */
  requestResend(beginSeqNo: number): void {
    for (const session of this.#sessions) {
      if (session.loggedOn && session.kind === 'TRADE') {
        this.send(session, '2', [
          [7, String(beginSeqNo)],
          [16, '0'],
        ]);
      }
    }
  }

  /** Closes every connection and stops listening. */
  async stop(): Promise<void> {
    if (this.tickTimer !== null) clearInterval(this.tickTimer);
    this.tickTimer = null;
    for (const session of [...this.#sessions]) session.socket.destroy();
    await Promise.all(
      this.servers.map(
        server =>
          new Promise<void>(resolve => {
            server.close(() => resolve());
          }),
      ),
    );
    this.servers.length = 0;
  }

  // --- listening and framing ---------------------------------------------------

  private listen(kind: Kind, port: number): Promise<void> {
    const onSocket = (socket: net.Socket): void => this.accept(kind, socket);
    const server = this.#options.tls
      ? tls.createServer({ key: this.#options.tls.key, cert: this.#options.tls.cert }, onSocket)
      : net.createServer(onSocket);
    this.servers.push(server);
    return new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, this.host, () => {
        server.off('error', reject);
        this.ports[kind] = (server.address() as net.AddressInfo).port;
        resolve();
      });
    });
  }

  private accept(kind: Kind, socket: net.Socket): void {
    const session: Session = {
      kind,
      socket,
      splitter: new FrameSplitter(),
      loggedOn: false,
      account: null,
      clientCompId: '',
      clientSubId: '',
      nextIn: 1,
      nextOut: 1,
      heartbeatMs: 0,
      lastSentAt: Date.now(),
      heartbeatTimer: null,
      sent: new Map(),
      subscriptions: new Map(),
      writeAt: 0,
      resendRequested: false,
    };
    this.#sessions.add(session);
    socket.setNoDelay(true);
    socket.on('error', () => {
      // A reset by the peer is an ordinary way for a test connection to end.
    });
    socket.on('close', () => {
      if (session.heartbeatTimer !== null) clearInterval(session.heartbeatTimer);
      this.#sessions.delete(session);
    });
    socket.on('data', (chunk: Buffer) => {
      for (const result of session.splitter.push(chunk)) {
        if (socket.destroyed) return;
        if (result.kind === 'error') {
          // The real server is documented not to answer invalid FIX at all.
          if (!session.loggedOn) socket.destroy();
          continue;
        }
        let message: FixMessage;
        try {
          message = decodeMessage(result.frame);
        } catch {
          if (!session.loggedOn) socket.destroy();
          continue;
        }
        this.log.push({ direction: 'in', kind, message: withoutPassword(message) });
        try {
          this.onMessage(session, message);
        } catch (error) {
          // A message the handlers cannot make sense of: refuse it, keep serving.
          try {
            this.send(session, '3', [
              [45, message.get(34) ?? '0'],
              [58, error instanceof Error ? error.message : 'Invalid message'],
              [372, message.msgType || '0'],
              [373, '5'],
            ]);
          } catch {
            // Not even the refusal can be written. Whatever a peer sends must
            // not bring the simulator down: drop the connection instead.
            socket.destroy();
          }
        }
      }
    });
  }

  // --- sending -------------------------------------------------------------------

  private send(session: Session, msgType: string, body: FixField[], seqOverride?: { seqNum: number; possDup: boolean }): void {
    if (session.socket.destroyed) return;
    let seqNum: number;
    if (seqOverride !== undefined) {
      seqNum = seqOverride.seqNum;
    } else {
      if (this.skipNext > 0) {
        this.skipNext -= 1;
        session.nextOut += 1;
      }
      seqNum = session.nextOut;
      session.nextOut += 1;
      if (!isAdmin(msgType)) session.sent.set(seqNum, { msgType, body });
    }
    // Header in the order of the server examples in the documentation.
    const fields: FixField[] = [
      [35, msgType],
      [34, String(seqNum)],
      [49, 'CSERVER'],
      [50, session.kind],
      [52, formatUtcTimestamp(Date.now())],
      [56, session.clientCompId],
    ];
    if (session.clientSubId !== '') fields.push([57, session.clientSubId]);
    if (seqOverride?.possDup === true) fields.push([43, 'Y'], [122, formatUtcTimestamp(Date.now())]);
    fields.push(...body);
    let bytes = encodeMessage(fields);
    this.log.push({ direction: 'out', kind: session.kind, message: decodeMessage(bytes) });

    if (seqOverride === undefined) {
      if (this.loseNext > 0) {
        this.loseNext -= 1;
        return;
      }
      if (this.garbleNext > 0) {
        this.garbleNext -= 1;
        bytes = Buffer.from(bytes);
        // Change the last digit of the CheckSum.
        const at = bytes.length - 2;
        bytes[at] = bytes[at] === 0x39 ? 0x30 : bytes[at]! + 1;
      }
    }
    if (this.faults.silent) return;
    session.lastSentAt = Date.now();
    const delay = this.faults.delayMs;
    const now = Date.now();
    if (delay <= 0 && session.writeAt <= now) {
      session.socket.write(bytes);
      return;
    }
    session.writeAt = Math.max(session.writeAt, now + delay);
    setTimeout(() => {
      if (!session.socket.destroyed) session.socket.write(bytes);
    }, session.writeAt - now);
  }

  // --- session level ---------------------------------------------------------------

  private onMessage(session: Session, message: FixMessage): void {
    const msgType = message.msgType;
    const seqNum = message.seqNum;
    if (seqNum === undefined) {
      session.socket.destroy();
      return;
    }
    if (!session.loggedOn) {
      if (msgType !== 'A') {
        session.socket.destroy();
        return;
      }
      this.onLogon(session, message, seqNum);
      return;
    }

    const dropAt = this.dropOn.indexOf(msgType);
    if (dropAt !== -1) {
      this.dropOn.splice(dropAt, 1);
      session.socket.destroy();
      return;
    }

    // Sequence Reset in reset mode ignores its own sequence number.
    if (msgType === '4') {
      const newSeqNo = message.getInt(36);
      const gapFill = message.get(123) === 'Y';
      if (newSeqNo !== undefined && (!gapFill || seqNum === session.nextIn) && newSeqNo > session.nextIn) {
        session.nextIn = newSeqNo;
        session.resendRequested = false;
      }
      return;
    }
    if (seqNum > session.nextIn) {
      if (!session.resendRequested) {
        session.resendRequested = true;
        this.send(session, '2', [
          [7, String(session.nextIn)],
          [16, '0'],
        ]);
      }
      return;
    }
    if (seqNum < session.nextIn) {
      if (message.get(43) === 'Y') return;
      this.send(session, '5', [[58, `MsgSeqNum too low, expecting ${session.nextIn} but received ${seqNum}`]]);
      session.socket.end();
      return;
    }
    session.nextIn = seqNum + 1;
    session.resendRequested = false;

    const ignoreAt = this.ignoreOn.indexOf(msgType);
    if (ignoreAt !== -1) {
      this.ignoreOn.splice(ignoreAt, 1);
      return;
    }

    const rejectAt = this.sessionRejections.findIndex(item => item.msgType === msgType);
    if (rejectAt !== -1) {
      const [rejection] = this.sessionRejections.splice(rejectAt, 1);
      this.send(session, '3', [
        [45, String(seqNum)],
        [58, rejection!.text],
        [372, msgType],
        [373, '5'],
      ]);
      return;
    }

    switch (msgType) {
      case '0':
        return;
      case '1': {
        const testReqId = message.get(112);
        this.send(session, '0', testReqId === undefined ? [] : [[112, testReqId]]);
        return;
      }
      case '2':
        this.onResendRequest(session, message);
        return;
      case '3':
        return;
      case '5':
        this.send(session, '5', []);
        session.loggedOn = false;
        session.socket.end();
        return;
      case 'A':
        return;
      case 'x':
        this.onSecurityListRequest(session, message);
        return;
    }
    if (session.kind === 'QUOTE' && msgType === 'V') {
      this.onMarketDataRequest(session, message);
      return;
    }
    if (session.kind === 'TRADE') {
      switch (msgType) {
        case 'D':
          this.onNewOrder(session, message, seqNum);
          return;
        case 'F':
          this.onCancel(session, message);
          return;
        case 'G':
          this.onReplace(session, message);
          return;
        case 'H':
          this.onOrderStatus(session, message);
          return;
        case 'AF':
          this.onMassStatus(session, message);
          return;
        case 'AN':
          this.onPositions(session, message);
          return;
      }
    }
    // Known to FIX but not served on this connection.
    this.send(session, 'j', [
      [45, String(seqNum)],
      [58, `INVALID_REQUEST: Message type ${msgType} is not supported on the ${session.kind} connection`],
      [372, msgType],
      [380, '0'],
    ]);
  }

  private onLogon(session: Session, message: FixMessage, seqNum: number): void {
    session.clientCompId = message.get(49) ?? '';
    session.clientSubId = message.get(50) ?? '';
    if (session.clientCompId === '') {
      // Nobody to address an answer to. The real server is documented not to
      // answer invalid FIX at all.
      session.socket.destroy();
      return;
    }
    const account = this.#accounts.get(session.clientCompId.toLowerCase());
    const expectedUser =
      account?.account.username ??
      account?.account.senderCompId.slice(account.account.senderCompId.lastIndexOf('.') + 1);
    let heartbeat: number | undefined;
    try {
      heartbeat = message.getInt(108);
    } catch {
      heartbeat = undefined;
    }
    const valid =
      account !== undefined &&
      (message.get(56) ?? '').toUpperCase() === 'CSERVER' &&
      message.get(57) === session.kind &&
      // "Must be set to QUOTE if TargetSubID=QUOTE."
      (session.kind !== 'QUOTE' || session.clientSubId === 'QUOTE') &&
      message.get(98) === '0' &&
      heartbeat !== undefined &&
      heartbeat >= 0 &&
      message.get(553) === expectedUser &&
      message.get(554) === account.account.password;
    if (!valid) {
      // The documented answer to a failed logon carries no TargetSubID.
      session.clientSubId = '';
      this.send(session, '5', [[58, 'InternalError: RET_INVALID_DATA']]);
      session.socket.end();
      return;
    }
    session.account = account;
    session.loggedOn = true;
    session.heartbeatMs = heartbeat! * 1000;
    const reset = message.get(141) === 'Y';
    session.nextIn = seqNum + 1;
    if (reset) session.nextOut = 1;
    const body: FixField[] = [
      [98, '0'],
      [108, String(heartbeat)],
    ];
    if (reset) body.push([141, 'Y']);
    this.send(session, 'A', body);
    if (session.heartbeatMs > 0) {
      session.heartbeatTimer = setInterval(
        () => {
          if (Date.now() - session.lastSentAt >= session.heartbeatMs) this.send(session, '0', []);
        },
        Math.max(10, session.heartbeatMs / 4),
      );
    }
  }

  private onResendRequest(session: Session, message: FixMessage): void {
    const begin = message.getInt(7) ?? 1;
    const requestedEnd = message.getInt(16) ?? 0;
    const end = requestedEnd === 0 ? session.nextOut - 1 : Math.min(requestedEnd, session.nextOut - 1);
    let gapStart = -1;
    const fillGap = (upTo: number): void => {
      if (gapStart === -1) return;
      this.send(
        session,
        '4',
        [
          [123, 'Y'],
          [36, String(upTo)],
        ],
        { seqNum: gapStart, possDup: true },
      );
      gapStart = -1;
    };
    for (let seqNum = begin; seqNum <= end; seqNum++) {
      const stored = session.sent.get(seqNum);
      if (stored === undefined) {
        // An administrative message or a skipped number: nothing to resend.
        if (gapStart === -1) gapStart = seqNum;
        continue;
      }
      fillGap(seqNum);
      this.send(session, stored.msgType, stored.body, { seqNum, possDup: true });
    }
    fillGap(end + 1);
  }

  // --- symbols ---------------------------------------------------------------------

  private onSecurityListRequest(session: Session, message: FixMessage): void {
    const requestId = required(message, 320);
    // "responce" is the spelling in the documented example.
    const head: FixField[] = [
      [320, requestId],
      [322, `responce:${requestId}`],
    ];
    if (required(message, 559) !== '0') {
      this.send(session, 'y', [...head, [560, '1']]);
      return;
    }
    const wanted = message.get(55);
    const symbols = this.market.list().filter(symbol => wanted === undefined || String(symbol.id) === wanted);
    if (symbols.length === 0) {
      this.send(session, 'y', [...head, [560, '2']]);
      return;
    }
    const body: FixField[] = [...head, [560, '0'], [146, String(symbols.length)]];
    for (const symbol of symbols) {
      body.push([55, String(symbol.id)], [1007, symbol.name], [1008, String(symbol.digits)]);
    }
    this.send(session, 'y', body);
  }

  // --- market data -----------------------------------------------------------------

  private onMarketDataRequest(session: Session, message: FixMessage): void {
    const requestId = required(message, 262);
    const requestType = required(message, 263);
    const depthText = required(message, 264);
    const symbolText = message.get(55) ?? '';
    const reject = (reason: string, text: string): void =>
      this.send(session, 'Y', [
        [58, text],
        [262, requestId],
        [281, reason],
      ]);
    if (requestType !== '1' && requestType !== '2') {
      reject('4', 'INVALID_REQUEST: SubscriptionRequestType should be either 1 or 2');
      return;
    }
    if (depthText !== '0' && depthText !== '1') {
      reject('5', 'INVALID_REQUEST: MarketDepth should be either 0 or 1');
      return;
    }
    if (requestType === '2') {
      // No answer to an unsubscribe is documented.
      session.subscriptions.delete(requestId);
      return;
    }
    const symbolId = Number(symbolText);
    if (!allDigits(symbolText)) {
      reject('0', `INVALID_REQUEST: Expected numeric symbolId, but got ${symbolText}`);
      return;
    }
    if (this.market.info(symbolId) === undefined) {
      reject('0', `INVALID_REQUEST: Symbol ${symbolText} not found`);
      return;
    }
    const subscription: Subscription = { symbolId, depth: depthText === '0', entryIds: [] };
    session.subscriptions.set(requestId, subscription);
    this.publish(session, subscription, true);
  }

  /** Sends the current price to one subscription: a snapshot for spot, a snapshot or an update for depth. */
  private publish(session: Session, subscription: Subscription, first: boolean): void {
    const symbol = String(subscription.symbolId);
    if (!subscription.depth) {
      const quote = this.market.quote(subscription.symbolId);
      this.send(session, 'W', [
        [55, symbol],
        [268, '2'],
        [269, '0'],
        [270, quote.bid],
        [269, '1'],
        [270, quote.ask],
      ]);
      return;
    }
    const levels = this.market.depth(subscription.symbolId);
    const oldIds = subscription.entryIds;
    const newIds = levels.map(() => String((this.entryCounter += 1)));
    subscription.entryIds = newIds;
    if (first) {
      const body: FixField[] = [
        [55, symbol],
        [268, String(levels.length)],
      ];
      levels.forEach((level, index) => {
        body.push([269, level.side === 'BID' ? '0' : '1'], [270, level.price], [271, level.size], [278, newIds[index]!]);
      });
      this.send(session, 'W', body);
      return;
    }
    const body: FixField[] = [[268, String(levels.length + oldIds.length)]];
    levels.forEach((level, index) => {
      body.push(
        [279, '0'],
        [269, level.side === 'BID' ? '0' : '1'],
        [278, newIds[index]!],
        [55, symbol],
        [270, level.price],
        [271, level.size],
      );
    });
    for (const id of oldIds) body.push([279, '2'], [278, id], [55, symbol]);
    this.send(session, 'X', body);
  }

  private afterPriceChange(symbolIds: number[]): void {
    if (symbolIds.length === 0) return;
    for (const session of this.#sessions) {
      if (!session.loggedOn) continue;
      for (const subscription of session.subscriptions.values()) {
        if (symbolIds.includes(subscription.symbolId)) this.publish(session, subscription, false);
      }
    }
    for (const account of this.#accounts.values()) {
      for (const order of [...account.orders.values()]) {
        if (order.status !== '0') continue;
        if (order.expireAt !== undefined && order.expireAt <= Date.now()) {
          order.status = 'C';
          this.report(account, order, 'C');
          continue;
        }
        if (symbolIds.includes(order.symbolId) && this.isTriggered(order)) this.fill(account, order);
      }
    }
  }

  // --- orders ----------------------------------------------------------------------

  private onNewOrder(session: Session, message: FixMessage, seqNum: number): void {
    const account = session.account!;
    for (const tag of [11, 55, 54, 60, 38, 40]) {
      if (!message.has(tag)) {
        this.send(session, '3', [
          [45, String(seqNum)],
          [58, 'Required tag missing'],
          [371, String(tag)],
          [372, 'D'],
          [373, '1'],
        ]);
        return;
      }
    }
    const clOrdId = required(message, 11);
    const side = required(message, 54);
    const type = required(message, 40);
    const refuse = (text: string): void =>
      this.send(session, 'j', [
        [58, text],
        [379, clOrdId],
        [380, '0'],
      ]);
    if (side !== '1' && side !== '2') {
      this.send(session, '3', [[45, String(seqNum)], [58, 'Value is incorrect (out of range) for this tag'], [371, '54'], [372, 'D'], [373, '5']]);
      return;
    }
    if (type !== '1' && type !== '2' && type !== '3') {
      this.send(session, '3', [[45, String(seqNum)], [58, 'Value is incorrect (out of range) for this tag'], [371, '40'], [372, 'D'], [373, '5']]);
      return;
    }
    const symbolText = required(message, 55);
    const symbol = allDigits(symbolText) ? this.market.info(Number(symbolText)) : undefined;
    if (symbol === undefined) {
      refuse(`INVALID_REQUEST: Symbol ${symbolText} not found`);
      return;
    }
    const qty = required(message, 38);
    if (!validQuantity(qty)) {
      refuse(`INVALID_REQUEST: OrderQty ${qty} is not a positive number with at most two decimal places`);
      return;
    }
    const price = message.get(44);
    const stopPx = message.get(99);
    if (type === '2' && !validPrice(price, symbol.digits)) {
      refuse('INVALID_REQUEST: A limit order needs a valid Price');
      return;
    }
    if (type === '3' && !validPrice(stopPx, symbol.digits)) {
      refuse('INVALID_REQUEST: A stop order needs a valid StopPx');
      return;
    }
    if (account.byClOrdId.has(clOrdId)) {
      refuse(`INVALID_REQUEST: ClOrdID ${clOrdId} was already used`);
      return;
    }
    const positionId = message.get(721);
    if (positionId !== undefined && !account.positions.has(positionId)) {
      refuse(`POSITION_NOT_FOUND:Position with id=${positionId} not found.`);
      return;
    }
    const expireTime = type === '1' ? undefined : message.get(126);
    let expireAt: number | undefined;
    if (expireTime !== undefined) {
      try {
        expireAt = parseUtcTimestamp(expireTime);
      } catch {
        refuse('INVALID_REQUEST: ExpireTime is not a UTC timestamp');
        return;
      }
    }

    const orderId = String((this.orderCounter += 1));
    const order: Order = {
      orderId,
      clOrdIds: [clOrdId],
      symbolId: symbol.id,
      side,
      type,
      qty,
      positionId: positionId ?? orderId,
      status: '0',
      cumQty: '0',
      transactTime: formatUtcTimestamp(Date.now()),
    };
    if (type === '2' && price !== undefined) order.price = price;
    if (type === '3' && stopPx !== undefined) order.stopPx = stopPx;
    if (expireTime !== undefined && expireAt !== undefined) {
      order.expireTime = expireTime;
      order.expireAt = expireAt;
    }
    const label = message.get(494);
    if (label !== undefined) order.label = label;
    account.orders.set(orderId, order);
    account.byClOrdId.set(clOrdId, order);

    const rejection = this.orderRejections.shift();
    if (rejection !== undefined) {
      order.status = '8';
      this.report(account, order, '8', { text: rejection });
      return;
    }
    this.report(account, order, '0');
    if (type === '1' || this.isTriggered(order)) this.fill(account, order);
  }

  /** Whether a resting order trades at the current price. Market orders always do. */
  private isTriggered(order: Order): boolean {
    const quote = this.market.quote(order.symbolId);
    if (order.type === '1') return true;
    if (order.type === '2') {
      // A limit trades when the market is at its price or better.
      return order.side === '1'
        ? compareDecimals(quote.ask, order.price!) <= 0
        : compareDecimals(quote.bid, order.price!) >= 0;
    }
    // A stop trades once the market has moved through its price.
    return order.side === '1'
      ? compareDecimals(quote.ask, order.stopPx!) >= 0
      : compareDecimals(quote.bid, order.stopPx!) <= 0;
  }

  /** Fills the whole order at the current price: the ask for a buy, the bid for a sell. */
  private fill(account: AccountState, order: Order): void {
    const quote = this.market.quote(order.symbolId);
    const priceText = order.side === '1' ? quote.ask : quote.bid;
    const digits = this.market.info(order.symbolId)!.digits;
    const price = decimalToScaled(priceText, digits);
    const qty = decimalToScaled(order.qty, QTY_SCALE);
    const position = account.positions.get(order.positionId);
    if (position === undefined) {
      account.positions.set(order.positionId, {
        id: order.positionId,
        symbolId: order.symbolId,
        side: order.side,
        qty,
        avg: price,
      });
    } else if (position.side === order.side) {
      const total = position.qty + qty;
      // Volume-weighted average, rounded half up to the symbol's digits.
      position.avg = (position.avg * position.qty + price * qty + total / 2n) / total;
      position.qty = total;
    } else if (qty >= position.qty) {
      account.positions.delete(position.id);
    } else {
      position.qty -= qty;
    }
    order.status = '2';
    order.cumQty = order.qty;
    order.avgPx = priceText;
    order.transactTime = formatUtcTimestamp(Date.now());
    this.report(account, order, 'F', { lastQty: order.qty });
  }

  private onCancel(session: Session, message: FixMessage): void {
    const account = session.account!;
    const clOrdId = required(message, 11);
    const origClOrdId = required(message, 41);
    const order = this.findOrder(account, origClOrdId, message.get(37));
    if (order === undefined || order.status !== '0') {
      this.send(session, 'j', [
        [58, `ORDER_NOT_FOUND:Order with clientOrderId=${origClOrdId} not found.`],
        [379, clOrdId],
        [380, '0'],
      ]);
      return;
    }
    const rejection = this.cancelRejections.shift();
    if (rejection !== undefined) {
      this.send(session, '9', [[11, clOrdId], [37, order.orderId], [39, order.status], [41, origClOrdId], [58, rejection], [434, '1']]);
      return;
    }
    order.status = '4';
    this.report(account, order, '4', { clOrdId, origClOrdId });
  }

  private onReplace(session: Session, message: FixMessage): void {
    const account = session.account!;
    const clOrdId = required(message, 11);
    const origClOrdId = required(message, 41);
    const qty = required(message, 38);
    const orderId = message.get(37);
    const order = this.findOrder(account, origClOrdId, orderId);
    const refuse = (text: string): void =>
      this.send(session, 'j', [
        [58, text],
        [379, clOrdId],
        [380, '0'],
      ]);
    if (order === undefined || order.status !== '0') {
      refuse(
        orderId !== undefined
          ? `ORDER_NOT_FOUND:Order with orderId:${orderId} isn't found`
          : `ORDER_NOT_FOUND:Order with clientOrderId=${origClOrdId} not found.`,
      );
      return;
    }
    const rejection = this.cancelRejections.shift();
    if (rejection !== undefined) {
      this.send(session, '9', [[11, clOrdId], [37, order.orderId], [39, order.status], [41, origClOrdId], [58, rejection], [434, '2']]);
      return;
    }
    const digits = this.market.info(order.symbolId)!.digits;
    const price = message.get(44);
    const stopPx = message.get(99);
    if (!validQuantity(qty) || (price !== undefined && !validPrice(price, digits)) || (stopPx !== undefined && !validPrice(stopPx, digits))) {
      refuse('INVALID_REQUEST: Invalid quantity or price');
      return;
    }
    if (account.byClOrdId.has(clOrdId)) {
      refuse(`INVALID_REQUEST: ClOrdID ${clOrdId} was already used`);
      return;
    }
    order.qty = qty;
    if (order.type === '2' && price !== undefined) order.price = price;
    if (order.type === '3' && stopPx !== undefined) order.stopPx = stopPx;
    const expireTime = message.get(126);
    if (expireTime !== undefined) {
      order.expireTime = expireTime;
      order.expireAt = parseUtcTimestamp(expireTime);
    }
    order.clOrdIds.push(clOrdId);
    account.byClOrdId.set(clOrdId, order);
    order.transactTime = formatUtcTimestamp(Date.now());
    this.report(account, order, '5', { clOrdId });
    if (this.isTriggered(order)) this.fill(account, order);
  }

  private onOrderStatus(session: Session, message: FixMessage): void {
    const account = session.account!;
    const clOrdId = required(message, 11);
    const order = account.byClOrdId.get(clOrdId);
    if (order === undefined) {
      this.send(session, 'j', [
        [58, `ORDER_NOT_FOUND:Order with clientOrderId=${clOrdId} not found.`],
        [379, clOrdId],
        [380, '0'],
      ]);
      return;
    }
    this.sendReport(session, order, 'I', { clOrdId });
  }

  private onMassStatus(session: Session, message: FixMessage): void {
    const account = session.account!;
    const requestId = required(message, 584);
    if (required(message, 585) !== '7') {
      this.send(session, 'j', [[58, 'INVALID_REQUEST: Only MassStatusReqType 7 is supported'], [379, requestId], [380, '0']]);
      return;
    }
    const open = [...account.orders.values()].filter(order => order.status === '0');
    if (open.length === 0) {
      this.send(session, 'j', [[58, 'ORDER_NOT_FOUND:No orders found.'], [379, requestId], [380, '0']]);
      return;
    }
    for (const order of open) {
      this.sendReport(session, order, 'I', { massStatusReqId: requestId, total: open.length, omitClOrdId: true });
    }
  }

  private onPositions(session: Session, message: FixMessage): void {
    const account = session.account!;
    const requestId = required(message, 710);
    const wanted = message.get(721);
    const positions = [...account.positions.values()].filter(position => wanted === undefined || position.id === wanted);
    if (positions.length === 0) {
      this.send(session, 'AP', [
        [710, requestId],
        [727, '0'],
        [728, '2'],
      ]);
      return;
    }
    for (const position of positions) {
      const digits = this.market.info(position.symbolId)!.digits;
      const qty = scaledToDecimal(position.qty, QTY_SCALE);
      this.send(session, 'AP', [
        [55, String(position.symbolId)],
        [710, requestId],
        [721, position.id],
        [727, String(positions.length)],
        [728, '0'],
        [730, scaledToDecimal(position.avg, digits)],
        [702, '1'],
        [704, position.side === '1' ? qty : '0'],
        [705, position.side === '2' ? qty : '0'],
      ]);
    }
  }

  private findOrder(account: AccountState, clOrdId: string, orderId: string | undefined): Order | undefined {
    return (orderId === undefined ? undefined : account.orders.get(orderId)) ?? account.byClOrdId.get(clOrdId);
  }

  /** Sends an Execution Report to every trade connection of the account. */
  private report(account: AccountState, order: Order, execType: string, extra: ReportExtra = {}): void {
    for (const session of this.#sessions) {
      if (session.loggedOn && session.kind === 'TRADE' && session.account === account) {
        this.sendReport(session, order, execType, extra);
      }
    }
  }

  private sendReport(session: Session, order: Order, execType: string, extra: ReportExtra): void {
    const filled = order.status === '2';
    const body: FixField[] = [];
    if (order.avgPx !== undefined) body.push([6, order.avgPx]);
    if (extra.omitClOrdId !== true) body.push([11, extra.clOrdId ?? order.clOrdIds[order.clOrdIds.length - 1]!]);
    body.push([14, order.cumQty]);
    if (extra.lastQty !== undefined) body.push([32, extra.lastQty]);
    body.push([37, order.orderId], [38, order.qty], [39, order.status], [40, order.type]);
    if (extra.origClOrdId !== undefined) body.push([41, extra.origClOrdId]);
    if (order.price !== undefined) body.push([44, order.price]);
    body.push([54, order.side], [55, String(order.symbolId)]);
    if (extra.text !== undefined) body.push([58, extra.text]);
    body.push([59, order.type === '1' ? '3' : order.expireTime !== undefined ? '6' : '1'], [60, order.transactTime]);
    if (order.stopPx !== undefined) body.push([99, order.stopPx]);
    if (execType === '8') body.push([103, '0']);
    if (order.expireTime !== undefined) body.push([126, order.expireTime]);
    // As in the documented cancel example, a cancelled order still shows its open quantity.
    body.push([150, execType], [151, filled || order.status === '8' ? '0' : order.qty]);
    if (order.label !== undefined) body.push([494, order.label]);
    if (extra.massStatusReqId !== undefined) body.push([584, extra.massStatusReqId]);
    body.push([721, order.positionId]);
    if (extra.total !== undefined) body.push([911, String(extra.total)]);
    this.send(session, '8', body);
  }
}

interface ReportExtra {
  clOrdId?: string;
  origClOrdId?: string;
  lastQty?: string;
  text?: string;
  massStatusReqId?: string;
  total?: number;
  omitClOrdId?: boolean;
}

function isAdmin(msgType: string): boolean {
  return msgType === '0' || msgType === '1' || msgType === '2' || msgType === '3' || msgType === '4' || msgType === '5' || msgType === 'A';
}

function required(message: FixMessage, tag: number): string {
  const value = message.get(tag);
  if (value === undefined) throw new CTraderFixError(`Required tag missing: ${tag}`);
  return value;
}

function allDigits(text: string): boolean {
  if (text.length === 0 || text.length > 15) return false;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x30 || code > 0x39) return false;
  }
  return true;
}

function validQuantity(text: string): boolean {
  if (!isDecimal(text)) return false;
  try {
    return decimalToScaled(text, QTY_SCALE) > 0n;
  } catch {
    return false;
  }
}

function validPrice(text: string | undefined, digits: number): boolean {
  if (text === undefined || !isDecimal(text)) return false;
  try {
    return decimalToScaled(text, digits) > 0n;
  } catch {
    return false;
  }
}
