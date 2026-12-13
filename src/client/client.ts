import { randomBytes } from 'node:crypto';
import type * as tls from 'node:tls';
import type { FixField, FixMessage } from '../codec/message.js';
import { MsgType, Tag } from '../codec/tags.js';
import { unencodableReason } from '../codec/encode.js';
import {
  CTraderFixError,
  FixBusinessRejectError,
  FixConnectionError,
  FixOutcomeUnknownError,
  FixRequestFailedError,
  FixSessionRejectError,
  FixTimeoutError,
} from '../errors.js';
import type { SessionConfig } from '../session/session.js';
import { resolveReconnectOptions, type ReconnectOptions } from '../transport/backoff.js';
import { FixConnection, type CloseInfo, type ConnectionSettings } from './connection.js';
import { parseSecurityList, symbolIdOf } from './mapping.js';
import type { SymbolInfo } from './types.js';

export type Environment = 'demo' | 'live';

/** Which of the two cTrader FIX connections a client speaks on. */
export type SessionKind = 'QUOTE' | 'TRADE';

/**
 * Ports of the cTrader FIX API. The Rules of Engagement name none; these are
 * the numbers in the picture of the FIX API window in Spotware's
 * documentation (see docs/protocol-notes.md). The FIX API window of the
 * cTrader application shows the values for an account, and those are the
 * ones to trust.
 */
export const DEFAULT_PORTS: Readonly<Record<SessionKind, { plain: number; tls: number }>> = {
  QUOTE: { plain: 5201, tls: 5211 },
  TRADE: { plain: 5202, tls: 5212 },
};

export interface ClientOptions {
  /** Host name from the FIX API window of the cTrader application. */
  host: string;
  /** Port. Defaults to 5211 (price) or 5212 (trade) with TLS, 5201 or 5202 without. */
  port?: number;
  /** Use TLS. Defaults to true; the password travels in the Logon message. */
  tls?: boolean;
  /** Extra options for `tls.connect`, for example `ca`. */
  tlsOptions?: tls.ConnectionOptions;
  /** SenderCompID (49): `<environment>.<broker id>.<account number>`, for example `demo.somebroker.1234567`. */
  senderCompId: string;
  /**
   * Password (554) of the FIX API credentials. Like every value sent, it may
   * hold the characters U+0000 to U+00FF except U+0001; `connect()` rejects
   * anything else before a byte is sent.
   */
  password: string;
  /** Username (553): the account number. Defaults to the last part of `senderCompId`. */
  username?: string;
  /** SenderSubID (50). Defaults to `QUOTE` on the price connection and `TRADE` on the trade connection. */
  senderSubId?: string;
  /**
   * TargetCompID (56). Defaults to `CSERVER`, the value the Rules of
   * Engagement give. Spotware's picture of the FIX API window writes it
   * `cServer`; pass it exactly as your own window shows it.
   */
  targetCompId?: string;
  /** HeartBtInt (108) in seconds. Defaults to 30. 0 turns heartbeats off. */
  heartbeatIntervalSec?: number;
  /**
   * Must be `true` to connect with a SenderCompID that does not start with
   * `demo.`. Such an account is treated as live, where orders trade real money.
   */
  allowLive?: boolean;
  /** How long to wait for the answer to a request, in milliseconds. Defaults to 15000. */
  requestTimeoutMs?: number;
  /** How long to wait for the socket (and TLS handshake). Defaults to 10000. */
  connectTimeoutMs?: number;
  /** How long to wait for the answer to Logon. Defaults to 10000. */
  logonTimeoutMs?: number;
  /** How long to wait for the answer to Logout when closing. Defaults to 5000. */
  logoutTimeoutMs?: number;
  /**
   * Reconnect and log on again after a session is lost. `true` uses the
   * default back-off (1 s doubling to 30 s, half of it random). Defaults to
   * `true` on the price connection, where subscriptions are renewed, and to
   * `false` on the trade connection. Reconnecting never resends an order.
   */
  reconnect?: boolean | ReconnectOptions;
  /**
   * Makes the ids this client puts on requests: ClOrdID, MDReqID, PosReqID
   * and the like. Each call must return a new value. The default is a random
   * prefix followed by a counter.
   */
  generateId?: () => string;
  /** Receives one line per message sent (`>`), received (`<`) or note (`!`). The password is masked. */
  debug?: (line: string) => void;
}

/** The environment named by the first part of a SenderCompID. Anything other than `demo` counts as live. */
export function environmentOf(senderCompId: string): Environment {
  const dot = senderCompId.indexOf('.');
  const first = dot === -1 ? senderCompId : senderCompId.slice(0, dot);
  return first.toLowerCase() === 'demo' ? 'demo' : 'live';
}

/**
 * Returns `value` when it can be written as a FIX field, and throws otherwise.
 * The error names the option or parameter and never quotes the value.
 */
export function checkFixText(name: string, value: string): string {
  const reason = unencodableReason(value);
  if (reason !== undefined) {
    throw new CTraderFixError(
      `${name} cannot be sent in a FIX message: it ${reason}. ` +
        'A value may hold the characters U+0000 to U+00FF (ISO 8859-1) except U+0001, and may not be empty.',
    );
  }
  return value;
}

/** The default id generator: eight random characters and a counter, letters and digits only. */
export function createIdGenerator(prefix?: string): () => string {
  const head = prefix ?? BigInt(`0x${randomBytes(6).toString('hex')}`).toString(36).padStart(8, '0').slice(-8);
  let counter = 0;
  return () => {
    counter += 1;
    return `${head}${counter.toString(36).padStart(4, '0')}`;
  };
}

/** What has arrived of an answer that comes as several messages. */
export interface Collected<T> {
  items: T[];
  /** How many messages the server said the answer has, once it has said so. */
  total?: number;
}

/**
 * What to do with a collected answer when the wait is over. If the server
 * announced a number and fewer arrived, the list is known to be incomplete
 * and the request fails, carrying what did arrive. If it never announced
 * one, there is no way to tell which message is the last, and what arrived
 * is the answer. Nothing at all is an ordinary timeout.
 */
export function settleCollected<T>(
  label: string,
  collected: Collected<T>,
  timeoutMs: number,
): { value: T[] } | { error: Error } | undefined {
  const { items, total } = collected;
  if (total !== undefined && items.length < total) {
    return {
      error: new FixTimeoutError(
        `${label}: ${items.length} of ${total} announced messages arrived within ${timeoutMs} ms; the list is incomplete`,
        items,
      ),
    };
  }
  return items.length > 0 ? { value: items } : undefined;
}

/** A request that waits for its answer. */
export interface PendingRequest {
  /** Unique key: request kind and id. */
  readonly key: string;
  /** The id a Business Message Reject would name in BusinessRejectRefID (379). */
  readonly refId: string;
  readonly seqNum: number;
  /** MsgType (35) of the request. */
  readonly msgType: string;
  /** Message name for error texts. */
  readonly label: string;
  /** True for requests that change something on the server: losing the answer leaves the outcome unknown. */
  readonly changesState: boolean;
  /** Free slot for whatever the answer handler collects. */
  data: unknown;
  resolve(value: unknown): void;
  reject(error: Error): void;
}

interface RequestSpec {
  key: string;
  refId: string;
  label: string;
  changesState: boolean;
  msgType: string;
  body: readonly FixField[];
  data?: unknown;
  /**
   * Called when the timeout fires. Return a value to resolve with it, or an
   * error to reject with it, instead of the usual timeout error.
   */
  onTimeout?: (pending: PendingRequest) => { value: unknown } | { error: Error } | undefined;
}

/**
 * What the price and trade clients share: the connection, the table of
 * requests waiting for answers, the symbol list and the events.
 */
export abstract class FixClient {
  /** `demo` or `live`, from the SenderCompID. */
  readonly environment: Environment;
  /** `QUOTE` for the price connection, `TRADE` for the trade connection. */
  readonly kind: SessionKind;

  protected readonly connection: FixConnection;
  protected readonly requestTimeoutMs: number;
  protected readonly nextId: () => string;
  private readonly pending = new Map<string, PendingRequest & { timer: ReturnType<typeof setTimeout> }>();
  private readonly closeHandlers = new Set<(info: CloseInfo) => void>();
  private readonly errorHandlers = new Set<(error: Error) => void>();
  private readonly reconnectHandlers = new Set<() => void>();

  protected constructor(kind: SessionKind, options: ClientOptions) {
    if (typeof options?.host !== 'string' || options.host === '') {
      throw new CTraderFixError('host is required: copy it from the FIX API window of the cTrader application');
    }
    if (typeof options.senderCompId !== 'string' || options.senderCompId === '') {
      throw new CTraderFixError('senderCompId is required');
    }
    if (typeof options.password !== 'string' || options.password === '') {
      throw new CTraderFixError('password is required');
    }
    // Everything that goes into the Logon is checked now, so that a value
    // that cannot be written fails here and not as a Logon nobody answers.
    checkFixText('senderCompId', options.senderCompId);
    checkFixText('password', options.password);
    if (options.username !== undefined) checkFixText('username', options.username);
    if (options.senderSubId !== undefined) checkFixText('senderSubId', options.senderSubId);
    if (options.targetCompId !== undefined) checkFixText('targetCompId', options.targetCompId);
    this.kind = kind;
    this.environment = environmentOf(options.senderCompId);
    if (this.environment === 'live' && options.allowLive !== true) {
      throw new CTraderFixError(
        'This SenderCompID does not start with "demo.", so it is treated as a live account, ' +
          'where orders trade real money. Pass allowLive: true to connect to it.',
      );
    }
    const useTls = options.tls ?? true;
    const heartbeatIntervalSec = options.heartbeatIntervalSec ?? 30;
    if (!Number.isInteger(heartbeatIntervalSec) || heartbeatIntervalSec < 0) {
      throw new CTraderFixError('heartbeatIntervalSec must be a whole number of seconds, 0 or more');
    }
    const session: SessionConfig = {
      senderCompId: options.senderCompId,
      targetCompId: options.targetCompId ?? 'CSERVER',
      heartbeatIntervalSec,
      // The Rules of Engagement ask for a sequence reset on every logon.
      resetSeqNum: true,
      logonTimeoutMs: options.logonTimeoutMs ?? 10000,
      logoutTimeoutMs: options.logoutTimeoutMs ?? 5000,
      resendTimeoutMs: Math.max(5000, heartbeatIntervalSec * 1000),
    };
    const reconnectOption = options.reconnect ?? kind === 'QUOTE';
    const settings: ConnectionSettings = {
      host: options.host,
      port: options.port ?? DEFAULT_PORTS[kind][useTls ? 'tls' : 'plain'],
      tls: useTls,
      ids: {
        senderCompId: options.senderCompId,
        targetCompId: session.targetCompId,
        senderSubId: options.senderSubId ?? kind,
        targetSubId: kind,
      },
      username: options.username ?? options.senderCompId.slice(options.senderCompId.lastIndexOf('.') + 1),
      session,
      connectTimeoutMs: options.connectTimeoutMs ?? 10000,
      reconnect:
        reconnectOption === false
          ? null
          : resolveReconnectOptions(reconnectOption === true ? {} : reconnectOption),
      now: Date.now,
      random: Math.random,
    };
    if (options.tlsOptions !== undefined) settings.tlsOptions = options.tlsOptions;
    if (options.debug !== undefined) settings.debug = options.debug;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 15000;
    this.nextId = options.generateId ?? createIdGenerator();

    this.connection = new FixConnection(settings, options.password, {
      onMessage: (message, possDup) => this.dispatch(message, possDup),
      onSessionReject: error => this.handleSessionReject(error),
      onGapFill: (begin, end) => this.handleGapFill(begin, end),
      onClose: info => this.handleClose(info),
      onReconnect: () => {
        this.onSessionRestored();
        for (const handler of [...this.reconnectHandlers]) this.safely(() => handler());
      },
      onError: error => this.emitError(error),
    });
  }

  /** True while the session is logged on. */
  get isOpen(): boolean {
    return this.connection.isOpen;
  }

  /**
   * The instruments of the account, from a Security List Request (35=x).
   * Symbol ids differ between brokers, so look them up by name here.
   */
  symbols(): Promise<SymbolInfo[]> {
    return this.securityList(undefined);
  }

  /** One instrument by FIX symbol id, or undefined when the server knows none with that id. */
  async symbol(symbolId: number): Promise<SymbolInfo | undefined> {
    const list = await this.securityList(symbolId);
    return list.find(item => item.id === symbolId);
  }

  /**
   * Called whenever a logged-on session ends: after `close()` (reason
   * `logged-out`), when the server logs the client out, or when the connection
   * is lost. `info.willReconnect` says whether the client will reconnect.
   */
  onClose(handler: (info: CloseInfo) => void): () => void {
    this.closeHandlers.add(handler);
    return () => this.closeHandlers.delete(handler);
  }

  /**
   * Called for problems that belong to no waiting request: a damaged frame, a
   * reject that names nothing this client sent, a message that cannot be read.
   */
  onError(handler: (error: Error) => void): () => void {
    this.errorHandlers.add(handler);
    return () => this.errorHandlers.delete(handler);
  }

  /** Called after the client has reconnected and logged on again by itself. */
  onReconnect(handler: () => void): () => void {
    this.reconnectHandlers.add(handler);
    return () => this.reconnectHandlers.delete(handler);
  }

  /** Logs out and closes the connection. Requests still waiting are rejected. */
  async close(): Promise<void> {
    await this.connection.close();
    this.failAll('closed by the caller');
  }

  /** The same as `close()`. */
  logout(): Promise<void> {
    return this.close();
  }

  // --- for subclasses --------------------------------------------------------

  /** Handles an application message. Return false when it is not one this client knows. */
  protected abstract handleMessage(message: FixMessage, possDup: boolean): boolean;

  /** The session is back after a reconnect. */
  protected onSessionRestored(): void {}

  /** The session ended. */
  protected onSessionEnded(): void {}

  protected open(): Promise<void> {
    return this.connection.open();
  }

  /** Sends a request and returns a promise for its answer. */
  protected request<T>(spec: RequestSpec, timeoutMs = this.requestTimeoutMs): Promise<T> {
    if (this.pending.has(spec.key)) {
      return Promise.reject(
        new CTraderFixError(`${spec.label} with id ${spec.refId} is already waiting for an answer; ids must be unique`),
      );
    }
    return new Promise<T>((resolve, reject) => {
      // Throws, before anything is written, when the session is not logged on.
      const seqNum = this.connection.send(spec.msgType, spec.body);
      const timer = setTimeout(() => {
        const entry = this.pending.get(spec.key);
        if (entry === undefined) return;
        const replacement = spec.onTimeout?.(entry);
        this.pending.delete(spec.key);
        if (replacement !== undefined && 'value' in replacement) {
          entry.resolve(replacement.value);
        } else if (replacement !== undefined) {
          entry.reject(replacement.error);
        } else if (spec.changesState) {
          entry.reject(
            new FixOutcomeUnknownError(spec.refId, 'timeout', `no answer to ${spec.label} within ${timeoutMs} ms`),
          );
        } else {
          entry.reject(new FixTimeoutError(`No answer to ${spec.label} (${spec.refId}) within ${timeoutMs} ms`));
        }
      }, timeoutMs);
      this.pending.set(spec.key, {
        key: spec.key,
        refId: spec.refId,
        seqNum,
        msgType: spec.msgType,
        label: spec.label,
        changesState: spec.changesState,
        data: spec.data,
        resolve: value => resolve(value as T),
        reject,
        timer,
      });
    });
  }

  protected pendingRequest(key: string): PendingRequest | undefined {
    return this.pending.get(key);
  }

  protected resolvePending(key: string, value: unknown): boolean {
    const entry = this.pending.get(key);
    if (entry === undefined) return false;
    clearTimeout(entry.timer);
    this.pending.delete(key);
    entry.resolve(value);
    return true;
  }

  protected rejectPending(key: string, error: Error): boolean {
    const entry = this.pending.get(key);
    if (entry === undefined) return false;
    clearTimeout(entry.timer);
    this.pending.delete(key);
    entry.reject(error);
    return true;
  }

  protected emitError(error: Error): void {
    for (const handler of [...this.errorHandlers]) this.safely(() => handler(error));
  }

  protected safely(call: () => void): void {
    try {
      call();
    } catch {
      // A handler that throws must not break message handling.
    }
  }

  // --- internals -------------------------------------------------------------

  private securityList(symbolId: number | undefined): Promise<SymbolInfo[]> {
    const id = this.nextId();
    const body: FixField[] = [
      [Tag.SecurityReqID, id],
      [Tag.SecurityListRequestType, '0'],
    ];
    if (symbolId !== undefined) body.push([Tag.Symbol, String(symbolIdOf(String(symbolId)))]);
    return this.request<SymbolInfo[]>({
      key: `sec:${id}`,
      refId: id,
      label: 'SecurityListRequest',
      changesState: false,
      msgType: MsgType.SecurityListRequest,
      body,
    });
  }

  private dispatch(message: FixMessage, possDup: boolean): void {
    try {
      const msgType = message.msgType;
      if (msgType === MsgType.BusinessMessageReject) {
        this.handleBusinessReject(message);
      } else if (msgType === MsgType.SecurityList) {
        this.handleSecurityList(message);
      } else if (!this.handleMessage(message, possDup)) {
        this.emitError(new CTraderFixError(`Unhandled message type ${msgType}: ${message.toString()}`));
      }
    } catch (error) {
      // A message that cannot be read must not stop the ones after it.
      this.emitError(error instanceof Error ? error : new CTraderFixError(String(error)));
    }
  }

  private handleSecurityList(message: FixMessage): void {
    const key = `sec:${message.get(Tag.SecurityReqID) ?? ''}`;
    if (this.pendingRequest(key) === undefined) {
      this.emitError(new CTraderFixError(`Security List for an unknown request: ${message.toString()}`));
      return;
    }
    const result = message.get(Tag.SecurityRequestResult) ?? '0';
    if (result === '0') {
      let symbols: SymbolInfo[];
      try {
        symbols = parseSecurityList(message);
      } catch (error) {
        this.rejectPending(key, error as Error);
        return;
      }
      this.resolvePending(key, symbols);
    } else if (result === '2') {
      this.resolvePending(key, []);
    } else {
      this.rejectPending(key, new FixRequestFailedError(MsgType.SecurityList, result, message.get(Tag.Text)));
    }
  }

  private handleBusinessReject(message: FixMessage): void {
    const fields: ConstructorParameters<typeof FixBusinessRejectError>[0] = {};
    const text = message.get(Tag.Text);
    const refId = message.get(Tag.BusinessRejectRefID);
    const refMsgType = message.get(Tag.RefMsgType);
    const reason = message.get(Tag.BusinessRejectReason);
    let refSeqNum: number | undefined;
    try {
      refSeqNum = message.getInt(Tag.RefSeqNum);
    } catch {
      refSeqNum = undefined;
    }
    if (text !== undefined) fields.text = text;
    if (refId !== undefined) fields.refId = refId;
    if (refSeqNum !== undefined) fields.refSeqNum = refSeqNum;
    if (refMsgType !== undefined) fields.refMsgType = refMsgType;
    if (reason !== undefined) fields.reason = reason;
    const error = new FixBusinessRejectError(fields);
    const entry = this.findPending(refId, refSeqNum, refMsgType);
    if (entry === undefined || !this.rejectPending(entry.key, error)) this.emitError(error);
  }

  private handleSessionReject(error: FixSessionRejectError): void {
    const entry = this.findPending(undefined, error.refSeqNum, error.refMsgType);
    if (entry === undefined || !this.rejectPending(entry.key, error)) this.emitError(error);
  }

  /**
   * The waiting request a reject is about. The id the reject names
   * (BusinessRejectRefID) decides; the sequence number (RefSeqNum) is used
   * only when no id is given. Either way RefMsgType, when present, has to be
   * the type of the request: a reject about something else, a request of
   * another connection for instance, must not settle an order.
   */
  private findPending(
    refId: string | undefined,
    seqNum: number | undefined,
    refMsgType: string | undefined,
  ): PendingRequest | undefined {
    for (const entry of this.pending.values()) {
      if (refMsgType !== undefined && refMsgType !== entry.msgType) continue;
      if (refId !== undefined ? entry.refId === refId : seqNum !== undefined && entry.seqNum === seqNum) return entry;
    }
    return undefined;
  }

  /** The server asked for these messages again and received a gap fill instead. */
  private handleGapFill(begin: number, end: number): void {
    for (const entry of [...this.pending.values()]) {
      if (entry.seqNum < begin || entry.seqNum > end) continue;
      this.rejectPending(
        entry.key,
        entry.changesState
          ? new FixOutcomeUnknownError(
              entry.refId,
              'not-resent',
              `the server asked for ${entry.label} (MsgSeqNum ${entry.seqNum}) to be sent again, and this client never sends an order twice`,
            )
          : new FixConnectionError(
              `${entry.label} (${entry.refId}) did not reach the server and was not sent again; repeat the request`,
            ),
      );
    }
  }

  private handleClose(info: CloseInfo): void {
    this.failAll(`the connection closed (${info.reason}${info.text ? `: ${info.text}` : ''})`);
    this.onSessionEnded();
    for (const handler of [...this.closeHandlers]) this.safely(() => handler(info));
  }

  private failAll(why: string): void {
    for (const entry of [...this.pending.values()]) {
      this.rejectPending(
        entry.key,
        entry.changesState
          ? new FixOutcomeUnknownError(entry.refId, 'disconnected', `${why} before ${entry.label} was answered`)
          : new FixConnectionError(`${entry.label} (${entry.refId}) was not answered: ${why}`),
      );
    }
  }
}
