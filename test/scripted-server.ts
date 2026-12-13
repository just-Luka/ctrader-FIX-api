import * as net from 'node:net';
import {
  FrameSplitter,
  QuoteClient,
  TradeClient,
  decodeMessage,
  encodeMessage,
  formatUtcTimestamp,
  type ClientOptions,
  type FixField,
  type FixMessage,
} from '../src/index.js';

/**
 * A server on localhost that does exactly what a test tells it to, including
 * things no well-behaved server does. It answers Logon and Logout by itself;
 * every other message goes to the handler.
 */
export interface ScriptedServer {
  readonly port: number;
  /** Every message the client sent, in order. */
  readonly received: FixMessage[];
  /** Sequence number the next message from the server will carry. Assign to it to leave a gap. */
  nextSeq: number;
  /** The messages of one type the client sent. */
  of(msgType: string): FixMessage[];
  /** Sends a message. `seq` reuses a number instead of taking the next one. */
  send(msgType: string, body?: readonly FixField[], options?: { seq?: number; possDup?: boolean }): void;
  /** The standard header of a server message as raw `tag=value` texts, for `rawFrame`. */
  header(msgType: string, seq: number): string[];
  /** Writes bytes as they are. */
  raw(bytes: Uint8Array): void;
  /** Closes the connection without a Logout. */
  drop(): void;
  close(): Promise<void>;
}

export const SCRIPTED_ACCOUNT = { senderCompId: 'demo.sim.1001', password: 'scripted-password' };

export async function scriptedServer(
  onMessage: (message: FixMessage, server: ScriptedServer) => void = () => {},
  kind: 'QUOTE' | 'TRADE' = 'TRADE',
): Promise<ScriptedServer> {
  let socket: net.Socket | null = null;
  const listener = net.createServer(accepted => {
    socket = accepted;
    api.nextSeq = 1;
    const splitter = new FrameSplitter();
    accepted.on('error', () => {});
    accepted.on('data', chunk => {
      for (const result of splitter.push(chunk)) {
        if (result.kind !== 'frame') continue;
        const message = decodeMessage(result.frame);
        api.received.push(message);
        if (message.msgType === 'A') {
          api.send('A', [[98, '0'], [108, message.get(108) ?? '30'], [141, 'Y']]);
        } else if (message.msgType === '5') {
          api.send('5');
        } else {
          onMessage(message, api);
        }
      }
    });
  });
  const api: ScriptedServer = {
    port: 0,
    received: [],
    nextSeq: 1,
    of: msgType => api.received.filter(message => message.msgType === msgType),
    header: (msgType, seq) => [
      `35=${msgType}`,
      `34=${seq}`,
      '49=CSERVER',
      `50=${kind}`,
      `52=${formatUtcTimestamp(Date.now())}`,
      `56=${SCRIPTED_ACCOUNT.senderCompId}`,
      `57=${kind}`,
    ],
    send(msgType, body = [], options = {}) {
      const seq = options.seq ?? api.nextSeq++;
      const fields: FixField[] = [
        [35, msgType],
        [34, String(seq)],
        [49, 'CSERVER'],
        [50, kind],
        [52, formatUtcTimestamp(Date.now())],
        [56, SCRIPTED_ACCOUNT.senderCompId],
        [57, kind],
      ];
      if (options.possDup === true) fields.push([43, 'Y'], [122, formatUtcTimestamp(Date.now())]);
      fields.push(...body);
      socket?.write(encodeMessage(fields));
    },
    raw: bytes => void socket?.write(bytes),
    drop: () => void socket?.destroy(),
    close: () =>
      new Promise<void>(resolve => {
        socket?.destroy();
        listener.close(() => resolve());
      }),
  };
  await new Promise<void>(resolve => listener.listen(0, '127.0.0.1', resolve));
  (api as { port: number }).port = (listener.address() as net.AddressInfo).port;
  return api;
}

function optionsFor(server: ScriptedServer, extra: Partial<ClientOptions>): ClientOptions {
  return { host: '127.0.0.1', port: server.port, tls: false, ...SCRIPTED_ACCOUNT, requestTimeoutMs: 1000, ...extra };
}

export function tradeClientFor(server: ScriptedServer, extra: Partial<ClientOptions> = {}): Promise<TradeClient> {
  return TradeClient.connect(optionsFor(server, extra));
}

export function quoteClientFor(server: ScriptedServer, extra: Partial<ClientOptions> = {}): Promise<QuoteClient> {
  return QuoteClient.connect(optionsFor(server, extra));
}

/** The body of an Execution Report that accepts the order in `order` (a New Order Single). */
export function accepted(order: FixMessage, extra: readonly FixField[] = []): FixField[] {
  return [
    [11, order.get(11) ?? ''],
    [37, '501'],
    [39, '0'],
    [150, '0'],
    [55, order.get(55) ?? '1'],
    [54, order.get(54) ?? '1'],
    [38, order.get(38) ?? '0'],
    ...extra,
  ];
}
