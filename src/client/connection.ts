import type * as tls from 'node:tls';
import { decodeMessage, peekHeader } from '../codec/decode.js';
import { encodeMessage } from '../codec/encode.js';
import { maskFrame } from '../codec/mask.js';
import type { FixField, FixMessage } from '../codec/message.js';
import { FrameSplitter } from '../codec/splitter.js';
import {
  CTraderFixError,
  FixConnectionError,
  FixInboundGapError,
  FixLogonError,
  FixParseError,
  FixSessionRejectError,
  FixTimeoutError,
} from '../errors.js';
import {
  buildOutboundFields,
  initialSessionState,
  step,
  type DisconnectReason,
  type SessionAction,
  type SessionConfig,
  type SessionIds,
  type SessionInput,
  type SessionState,
} from '../session/session.js';
import { backoffDelay, type ResolvedReconnectOptions } from '../transport/backoff.js';
import { Transport } from '../transport/transport.js';

/** Why a session ended. */
export type CloseReason = DisconnectReason | 'connection-lost';

/** What `onClose` handlers receive. */
export interface CloseInfo {
  /** Why the session ended. */
  reason: CloseReason;
  /** Text (58) of the server's Logout, or a description of what went wrong. */
  text?: string;
  /** The socket or logon error behind the close, when there is one. */
  error?: Error;
  /** True when the client is going to reconnect by itself. */
  willReconnect: boolean;
}

/** Everything a connection needs, with defaults already applied. */
export interface ConnectionSettings {
  host: string;
  port: number;
  tls: boolean;
  tlsOptions?: tls.ConnectionOptions;
  ids: SessionIds;
  username: string;
  session: SessionConfig;
  connectTimeoutMs: number;
  reconnect: ResolvedReconnectOptions | null;
  debug?: (line: string) => void;
  now: () => number;
  random: () => number;
}

export interface ConnectionHandlers {
  onMessage(message: FixMessage, possDup: boolean): void;
  onSessionReject(error: FixSessionRejectError): void;
  /** The server asked for `begin..end` again and got a gap fill instead. */
  onGapFill(begin: number, end: number): void;
  onClose(info: CloseInfo): void;
  onReconnect(): void;
  onError(error: Error): void;
}

interface Deferred {
  resolve(): void;
  reject(error: Error): void;
}

/**
 * Drives one FIX session over one socket: it feeds received frames and the
 * passing of time into the session state machine and carries out the actions
 * that come back. It also owns reconnection. It knows nothing about orders or
 * quotes.
 */
export class FixConnection {
  private readonly settings: ConnectionSettings;
  private readonly handlers: ConnectionHandlers;
  // Kept in a private field so that printing the object never shows it.
  readonly #password: string;

  private transport: Transport | null = null;
  private readonly splitter = new FrameSplitter();
  private state: SessionState;
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private opening: Deferred | null = null;
  private closing: Array<() => void> = [];
  private started = false;
  private closedByUser = false;
  /** True from logged-on until the session ends. */
  private established = false;

  constructor(settings: ConnectionSettings, password: string, handlers: ConnectionHandlers) {
    this.settings = settings;
    this.#password = password;
    this.handlers = handlers;
    this.state = initialSessionState(settings.session, settings.now());
  }

  /** True while the session is logged on. */
  get isOpen(): boolean {
    return this.state.status === 'active';
  }

  /** Connects and logs on. Resolves when the server has accepted the Logon. */
  async open(): Promise<void> {
    if (this.started) throw new FixConnectionError('The connection was already opened');
    this.started = true;
    await this.establish();
  }

  /**
   * Sends an application message and returns the sequence number it was given.
   * Throws, without sending anything and without using up a sequence number,
   * `FixConnectionError` when the session is not logged on and `FixParseError`
   * when a value cannot be written as FIX.
   */
  send(msgType: string, body: readonly FixField[]): number {
    if (this.state.status !== 'active') {
      throw new FixConnectionError('The session is not logged on; nothing was sent');
    }
    const seqNum = this.state.nextOutSeq;
    const now = this.settings.now();
    // Encode once before the session hears of it: a value that cannot be
    // written throws here, and then no sequence number has been used up.
    encodeMessage(buildOutboundFields(this.settings.ids, { msgType, seqNum, body }, now));
    this.feed({ type: 'send', now, msgType, body });
    return seqNum;
  }

  /** Logs out, waits for the server's confirmation (or a timeout) and closes the socket. */
  close(): Promise<void> {
    this.closedByUser = true;
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.transport === null || this.state.status === 'disconnected') {
      return Promise.resolve();
    }
    return new Promise<void>(resolve => {
      this.closing.push(resolve);
      this.feed({ type: 'logout', now: this.settings.now() });
    });
  }

  // -------------------------------------------------------------------------

  private async establish(): Promise<void> {
    const { settings } = this;
    this.splitter.reset();
    this.state = initialSessionState(settings.session, settings.now());
    const transport = new Transport(
      {
        host: settings.host,
        port: settings.port,
        tls: settings.tls,
        ...(settings.tlsOptions === undefined ? {} : { tlsOptions: settings.tlsOptions }),
        connectTimeoutMs: settings.connectTimeoutMs,
      },
      {
        onData: chunk => {
          if (this.transport === transport) this.receive(chunk);
        },
        onClose: error => {
          if (this.transport !== transport) return;
          this.feed({ type: 'disconnected', now: settings.now() });
          this.endSession('connection-lost', undefined, error);
        },
      },
    );
    this.transport = transport;
    try {
      await transport.connect();
    } catch (error) {
      if (this.transport === transport) this.transport = null;
      throw error;
    }
    if (this.closedByUser) {
      transport.destroy();
      throw new FixConnectionError('The connection was closed while it was being opened');
    }
    await new Promise<void>((resolve, reject) => {
      this.opening = { resolve, reject };
      this.startTicking();
      this.feed({
        type: 'connected',
        now: settings.now(),
        username: settings.username,
        password: this.#password,
      });
    });
  }

  private startTicking(): void {
    this.stopTicking();
    const { session } = this.settings;
    const heartbeatMs = session.heartbeatIntervalSec * 1000;
    const period = Math.max(
      10,
      Math.min(1000, heartbeatMs > 0 ? heartbeatMs / 10 : 1000, session.logonTimeoutMs / 4, session.logoutTimeoutMs / 4),
    );
    this.tickTimer = setInterval(() => this.feed({ type: 'tick', now: this.settings.now() }), period);
  }

  private stopTicking(): void {
    if (this.tickTimer !== null) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
  }

  private receive(chunk: Buffer): void {
    for (const result of this.splitter.push(chunk)) {
      if (this.state.status === 'disconnected') return;
      const now = this.settings.now();
      if (result.kind === 'error') {
        this.debug(`! ${result.error.name}: ${result.error.message}`);
        this.feed({ type: 'garbled', now });
        this.report(result.error);
        continue;
      }
      let message: FixMessage;
      try {
        message = decodeMessage(result.frame);
      } catch (error) {
        // Length and checksum were right, so this is a message, and it used
        // up a sequence number: refuse it with a Reject and count it.
        this.debug(`< ${maskFrame(result.frame, Number.MAX_SAFE_INTEGER)}`);
        this.debug(`! ${(error as Error).name}: ${(error as Error).message}`);
        const header = peekHeader(result.frame);
        const input: Extract<SessionInput, { type: 'undecodable' }> = {
          type: 'undecodable',
          now,
          text: (error as Error).message,
        };
        if (header.seqNum !== undefined) input.seqNum = header.seqNum;
        if (header.msgType !== undefined) input.msgType = header.msgType;
        if (error instanceof FixParseError && error.sessionRejectReason !== undefined) {
          input.reason = error.sessionRejectReason;
        }
        this.feed(input);
        this.report(error as Error);
        continue;
      }
      this.debug(`< ${maskFrame(result.frame, Number.MAX_SAFE_INTEGER)}`);
      this.feed({ type: 'message', now, message });
    }
  }

  private feed(input: SessionInput): void {
    const result = step(this.settings.session, this.state, input);
    this.state = result.state;
    for (const action of result.actions) this.perform(action);
  }

  private perform(action: SessionAction): void {
    switch (action.type) {
      case 'send': {
        const fields = buildOutboundFields(this.settings.ids, action.out, this.settings.now());
        let bytes: Buffer;
        try {
          bytes = encodeMessage(fields);
        } catch (error) {
          // Not reachable for what `send()` and the client's constructor have
          // checked. Should it happen all the same, nothing reaches the wire
          // and the server will see a gap, so say so loudly.
          this.report(error as Error);
          return;
        }
        this.debug(`> ${maskFrame(bytes, Number.MAX_SAFE_INTEGER)}`);
        try {
          this.transport?.write(bytes);
        } catch {
          // The socket is already gone; its close event ends the session.
        }
        return;
      }
      case 'deliver':
        this.guard(() => this.handlers.onMessage(action.message, action.possDup));
        return;
      case 'logged-on': {
        this.established = true;
        this.reconnectAttempt = 0;
        const opening = this.opening;
        this.opening = null;
        opening?.resolve();
        return;
      }
      case 'session-reject':
        this.guard(() => this.handlers.onSessionReject(new FixSessionRejectError(action)));
        return;
      case 'outbound-gap-fill':
        this.guard(() => this.handlers.onGapFill(action.beginSeqNo, action.endSeqNo));
        return;
      case 'inbound-skipped':
        this.debug(`! messages ${action.beginSeqNo} to ${action.endSeqNo} from the server are lost (${action.why})`);
        this.report(new FixInboundGapError(action));
        return;
      case 'resend-request-ignored': {
        const text =
          `The server asked for messages from number ${action.beginSeqNo} on to be sent again, but the next number ` +
          `this client will use is ${action.nextOutSeq}: the two sides disagree about what was sent. Nothing was answered.`;
        this.debug(`! ${text}`);
        this.report(new CTraderFixError(text));
        return;
      }
      case 'disconnect':
        this.endSession(action.reason, action.text);
        return;
      case 'warning':
        this.debug(`! ${action.text}`);
        return;
      case 'send-refused':
        return;
    }
  }

  /** The session is over: release the socket, settle whoever waits, maybe reconnect. */
  private endSession(reason: CloseReason, text?: string, error?: Error): void {
    const transport = this.transport;
    if (transport === null) return;
    this.transport = null;
    this.stopTicking();
    this.splitter.reset();
    const wasEstablished = this.established;
    this.established = false;

    // Flush what was written (a Logout, for instance), then close.
    const closed = reason === 'connection-lost' ? Promise.resolve() : transport.close();
    const waiting = this.closing;
    this.closing = [];
    if (waiting.length > 0) void closed.then(() => waiting.forEach(resolve => resolve()));

    const opening = this.opening;
    if (opening !== null) {
      // The session never came up: the caller of open(), or the reconnect
      // loop, gets the error. No close event for a session that never existed.
      this.opening = null;
      opening.reject(logonFailure(reason, text, error, this.settings));
      return;
    }
    if (!wasEstablished) return;

    const willReconnect =
      this.settings.reconnect !== null &&
      !this.closedByUser &&
      reason !== 'logged-out' &&
      this.reconnectAttempt < this.settings.reconnect.maxAttempts;
    const info: CloseInfo = { reason, willReconnect };
    if (text !== undefined) info.text = text;
    if (error !== undefined) info.error = error;
    this.guard(() => this.handlers.onClose(info));
    if (willReconnect) this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    const policy = this.settings.reconnect;
    if (policy === null || this.closedByUser) return;
    this.reconnectAttempt += 1;
    const delay = backoffDelay(this.reconnectAttempt, policy, this.settings.random);
    this.debug(`! reconnecting in ${delay} ms (attempt ${this.reconnectAttempt})`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.establish().then(
        () => this.guard(() => this.handlers.onReconnect()),
        (error: Error) => {
          if (this.closedByUser) return;
          const refused = error instanceof FixLogonError;
          if (!refused && this.reconnectAttempt < policy.maxAttempts) {
            this.scheduleReconnect();
            return;
          }
          // Give up: the server refuses the logon, or the attempts ran out.
          const info: CloseInfo = {
            reason: refused ? 'logon-rejected' : 'connection-lost',
            error,
            willReconnect: false,
          };
          if (error instanceof FixLogonError && error.text !== undefined) info.text = error.text;
          this.guard(() => this.handlers.onClose(info));
        },
      );
    }, delay);
  }

  private report(error: Error): void {
    this.guard(() => this.handlers.onError(error));
  }

  /** A handler that throws must not break the session. */
  private guard(call: () => void): void {
    try {
      call();
    } catch (error) {
      this.debug(`! a handler threw: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private debug(line: string): void {
    const sink = this.settings.debug;
    if (sink === undefined) return;
    try {
      sink(line);
    } catch {
      // A debug sink must never affect the session.
    }
  }
}

/**
 * What to look at when a Logon gets no answer. The documentation says that
 * the server does not respond at all to a message it does not accept, so
 * silence, or a closed connection, is what a wrong value looks like.
 */
function logonHint(settings: ConnectionSettings): string {
  return (
    'A server may stay silent, or close the connection, when it does not accept the Logon. ' +
    'Check host, port, SenderCompID, SenderSubID and password, and TargetCompID: ' +
    `"${settings.ids.targetCompId}" was sent, and it has to be written exactly as the FIX API window of cTrader shows it.`
  );
}

function logonFailure(
  reason: CloseReason,
  text: string | undefined,
  error: Error | undefined,
  settings: ConnectionSettings,
): CTraderFixError {
  switch (reason) {
    case 'logon-rejected':
      return new FixLogonError(`The server refused the Logon: ${text ?? 'no reason given'}`, text);
    case 'logon-timeout':
      return new FixTimeoutError(
        `No answer to Logon within ${settings.session.logonTimeoutMs} ms. ${logonHint(settings)}`,
      );
    case 'connection-lost':
      return new FixConnectionError(
        'The connection closed before the server answered the Logon' +
          (error ? `: ${error.message}` : '') +
          `. ${logonHint(settings)}`,
        error ? { cause: error } : undefined,
      );
    case 'logged-out':
      return new FixConnectionError('The connection was closed while logging on');
    default:
      return new FixConnectionError(`Logon failed (${reason})${text ? `: ${text}` : ''}`);
  }
}
