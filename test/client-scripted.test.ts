import { afterEach, describe, expect, it } from 'vitest';
import {
  FixParseError,
  type CloseInfo,
  type ExecutionReport,
  type TradeClient,
} from '../src/index.js';
import { rawFrame, sleep, waitFor } from './helpers.js';
import { accepted, scriptedServer, tradeClientFor, type ScriptedServer } from './scripted-server.js';

// What the client does when the other side misbehaves in ways the simulator
// never does. Each test scripts its own server.

let server: ScriptedServer | undefined;
let trade: TradeClient | undefined;

afterEach(async () => {
  await trade?.close().catch(() => {});
  await server?.close();
  trade = undefined;
  server = undefined;
});

/** Collects what a client reports while a test runs. */
function watch(client: TradeClient) {
  const errors: Error[] = [];
  const closes: CloseInfo[] = [];
  const reports: ExecutionReport[] = [];
  client.onError(error => errors.push(error));
  client.onClose(info => closes.push(info));
  client.onExecution(report => reports.push(report));
  return { errors, closes, reports };
}

const ORDER = { symbolId: 1, side: 'BUY', quantity: '1000' } as const;

describe('a well-framed message that is not valid FIX', () => {
  it('with an empty value is read, and the session carries on', async () => {
    server = await scriptedServer((message, s) => {
      if (message.msgType !== 'D') return;
      s.raw(rawFrame([...s.header('8', s.nextSeq++), `11=${message.get(11)}`, '37=501', '39=0', '150=0', '58=']));
    });
    trade = await tradeClientFor(server);
    const seen = watch(trade);
    const report = await trade.marketOrder(ORDER);
    expect(report.execType).toBe('NEW');
    expect(report.text).toBe('');
    await sleep(50);
    expect(seen.errors).toEqual([]);
    expect(server.of('2')).toEqual([]);
    expect(server.of('3')).toEqual([]);
    expect(trade.isOpen).toBe(true);
  });

  it('with a field that cannot be read is refused with a Reject, counted, and reported', async () => {
    server = await scriptedServer((message, s) => {
      if (message.msgType !== 'D') return;
      // Number 2 is used up by a message nobody can read; number 3 is the real answer.
      s.raw(rawFrame([...s.header('8', s.nextSeq++), '11=whatever', '5x=1']));
      s.send('8', accepted(message));
    });
    trade = await tradeClientFor(server);
    const seen = watch(trade);
    const report = await trade.marketOrder(ORDER);
    expect(report.execType).toBe('NEW');

    await waitFor(() => server!.of('3').length === 1, 1000, 'the Reject');
    const reject = server.of('3')[0]!;
    expect(reject.get(45)).toBe('2');
    expect(reject.get(372)).toBe('8');
    expect(reject.get(373)).toBe('0');
    expect(reject.get(58)).toContain('not a number');
    // The sequence number was counted: no gap, no resend, no lost order.
    expect(server.of('2')).toEqual([]);
    expect(seen.errors).toHaveLength(1);
    expect(seen.errors[0]).toBeInstanceOf(FixParseError);
    expect(seen.closes).toEqual([]);
    // The next request is answered in sequence as usual.
    const next = trade.marketOrder(ORDER);
    expect((await next).execType).toBe('NEW');
    expect(server.of('2')).toEqual([]);
  });
});
