import { describe, expect, it } from 'vitest';
import {
  FixMessage,
  decodeMessage,
  encodeMessage,
  type FixField,
} from '../src/codec/index.js';
import {
  buildOutboundFields,
  initialSessionState,
  step,
  type SessionAction,
  type SessionConfig,
  type SessionInput,
  type SessionState,
  type SessionStatus,
  type SessionStep,
} from '../src/session/index.js';

const CONFIG: SessionConfig = {
  senderCompId: 'demo.sim.1001',
  targetCompId: 'CSERVER',
  heartbeatIntervalSec: 30,
  resetSeqNum: true,
  logonTimeoutMs: 10000,
  logoutTimeoutMs: 5000,
  resendTimeoutMs: 30000,
};

const T0 = 1_000_000;

/** A message as the server would send it. */
function inbound(msgType: string, seqNum: number, body: FixField[] = [], header: Partial<Record<49 | 56 | 8, string>> = {}): FixMessage {
  return new FixMessage([
    [8, header[8] ?? 'FIX.4.4'],
    [9, '0'],
    [35, msgType],
    [34, String(seqNum)],
    [49, header[49] ?? 'CSERVER'],
    [50, 'TRADE'],
    [52, '20260101-10:00:00.000'],
    [56, header[56] ?? 'demo.sim.1001'],
    ...body,
    [10, '000'],
  ]);
}

/** Runs inputs in order and returns the final state and every action. */
function run(config: SessionConfig, state: SessionState, inputs: SessionInput[]): { state: SessionState; actions: SessionAction[] } {
  const actions: SessionAction[] = [];
  for (const input of inputs) {
    const result = step(config, state, input);
    state = result.state;
    actions.push(...result.actions);
  }
  return { state, actions };
}

function stateIn(status: SessionStatus, config: SessionConfig = CONFIG): SessionState {
  const inputs: SessionInput[] = [];
  if (status !== 'disconnected') inputs.push({ type: 'connected', now: T0, username: '1001', password: 'secret' });
  if (status === 'active' || status === 'logout-sent') {
    inputs.push({ type: 'message', now: T0, message: inbound('A', 1, [[98, '0'], [108, String(config.heartbeatIntervalSec)], [141, 'Y']]) });
  }
  if (status === 'logout-sent') inputs.push({ type: 'logout', now: T0 });
  const { state } = run(config, initialSessionState(config, T0), inputs);
  expect(state.status).toBe(status);
  return state;
}

/** Short description of actions, for table rows. */
function summary(actions: SessionAction[]): string[] {
  return actions.map(action => {
    if (action.type === 'send') return `send ${action.out.msgType}`;
    if (action.type === 'disconnect') return `disconnect ${action.reason}`;
    return action.type;
  });
}

function sent(actions: SessionAction[], msgType?: string) {
  return actions.flatMap(action => (action.type === 'send' && (msgType === undefined || action.out.msgType === msgType) ? [action.out] : []));
}

const ORDER: FixField[] = [[11, 'abc'], [55, '1']];

describe('session state machine: every state against every input', () => {
  // In 'active' and 'logout-sent' the next inbound sequence number is 2.
  const rows: Array<[SessionStatus, string, SessionInput, SessionStatus, string[]]> = [
    ['disconnected', 'connected', { type: 'connected', now: T0 }, 'logon-sent', ['send A']],
    ['disconnected', 'send', { type: 'send', now: T0, msgType: 'D', body: ORDER }, 'disconnected', ['send-refused']],
    ['disconnected', 'tick', { type: 'tick', now: T0 }, 'disconnected', []],
    ['disconnected', 'logout', { type: 'logout', now: T0 }, 'disconnected', []],
    ['disconnected', 'disconnected', { type: 'disconnected', now: T0 }, 'disconnected', []],
    ['disconnected', 'garbled frame', { type: 'garbled', now: T0 }, 'disconnected', []],
    ['disconnected', 'unreadable message', { type: 'undecodable', now: T0, seqNum: 2, msgType: '8' }, 'disconnected', []],
    ['disconnected', 'Heartbeat', { type: 'message', now: T0, message: inbound('0', 1) }, 'disconnected', ['warning']],

    ['logon-sent', 'send', { type: 'send', now: T0, msgType: 'D', body: ORDER }, 'logon-sent', ['send-refused']],
    ['logon-sent', 'tick', { type: 'tick', now: T0 }, 'logon-sent', []],
    ['logon-sent', 'logout', { type: 'logout', now: T0 }, 'disconnected', ['disconnect logged-out']],
    ['logon-sent', 'disconnected', { type: 'disconnected', now: T0 }, 'disconnected', []],
    ['logon-sent', 'garbled frame', { type: 'garbled', now: T0 }, 'logon-sent', ['warning']],
    ['logon-sent', 'unreadable message', { type: 'undecodable', now: T0, seqNum: 2, msgType: '8' }, 'logon-sent', ['warning']],
    ['logon-sent', 'Logon', { type: 'message', now: T0, message: inbound('A', 1, [[108, '30'], [141, 'Y']]) }, 'active', ['logged-on']],
    ['logon-sent', 'Logout', { type: 'message', now: T0, message: inbound('5', 1, [[58, 'no']]) }, 'disconnected', ['disconnect logon-rejected']],
    ['logon-sent', 'Heartbeat', { type: 'message', now: T0, message: inbound('0', 1) }, 'disconnected', ['disconnect unexpected-message']],
    ['logon-sent', 'Execution Report', { type: 'message', now: T0, message: inbound('8', 1) }, 'disconnected', ['disconnect unexpected-message']],

    ['active', 'connected', { type: 'connected', now: T0 }, 'logon-sent', ['send A']],
    ['active', 'send', { type: 'send', now: T0, msgType: 'D', body: ORDER }, 'active', ['send D']],
    ['active', 'tick', { type: 'tick', now: T0 }, 'active', []],
    ['active', 'logout', { type: 'logout', now: T0 }, 'logout-sent', ['send 5']],
    ['active', 'disconnected', { type: 'disconnected', now: T0 }, 'disconnected', []],
    ['active', 'garbled frame', { type: 'garbled', now: T0 }, 'active', ['warning']],
    ['active', 'unreadable message', { type: 'undecodable', now: T0, seqNum: 2, msgType: '8' }, 'active', ['send 3']],
    ['active', 'Heartbeat', { type: 'message', now: T0, message: inbound('0', 2) }, 'active', []],
    ['active', 'Test Request', { type: 'message', now: T0, message: inbound('1', 2, [[112, 'ping']]) }, 'active', ['send 0']],
    ['active', 'Resend Request', { type: 'message', now: T0, message: inbound('2', 2, [[7, '1'], [16, '0']]) }, 'active', ['send 4', 'outbound-gap-fill']],
    ['active', 'Reject', { type: 'message', now: T0, message: inbound('3', 2, [[45, '1'], [58, 'bad']]) }, 'active', ['session-reject']],
    ['active', 'Sequence Reset', { type: 'message', now: T0, message: inbound('4', 2, [[36, '9']]) }, 'active', ['inbound-skipped']],
    ['active', 'Logout', { type: 'message', now: T0, message: inbound('5', 2) }, 'disconnected', ['send 5', 'disconnect server-logout']],
    ['active', 'Logon', { type: 'message', now: T0, message: inbound('A', 2) }, 'active', ['warning']],
    ['active', 'Execution Report', { type: 'message', now: T0, message: inbound('8', 2) }, 'active', ['deliver']],

    ['logout-sent', 'send', { type: 'send', now: T0, msgType: 'D', body: ORDER }, 'logout-sent', ['send-refused']],
    ['logout-sent', 'tick', { type: 'tick', now: T0 }, 'logout-sent', []],
    ['logout-sent', 'logout', { type: 'logout', now: T0 }, 'logout-sent', []],
    ['logout-sent', 'disconnected', { type: 'disconnected', now: T0 }, 'disconnected', []],
    ['logout-sent', 'garbled frame', { type: 'garbled', now: T0 }, 'logout-sent', ['warning']],
    ['logout-sent', 'unreadable message', { type: 'undecodable', now: T0, seqNum: 2, msgType: '8' }, 'logout-sent', ['send 3']],
    ['logout-sent', 'Heartbeat', { type: 'message', now: T0, message: inbound('0', 2) }, 'logout-sent', []],
    ['logout-sent', 'Test Request', { type: 'message', now: T0, message: inbound('1', 2, [[112, 'ping']]) }, 'logout-sent', ['send 0']],
    ['logout-sent', 'Logout', { type: 'message', now: T0, message: inbound('5', 2) }, 'disconnected', ['disconnect logged-out']],
    ['logout-sent', 'Execution Report', { type: 'message', now: T0, message: inbound('8', 2) }, 'logout-sent', ['deliver']],
  ];

  it.each(rows)('%s + %s', (status, _name, input, expectedStatus, expectedActions) => {
    const result = step(CONFIG, stateIn(status), input);
    expect(result.state.status).toBe(expectedStatus);
    expect(summary(result.actions)).toEqual(expectedActions);
  });

  it('never changes the state it was given', () => {
    for (const [status, , input] of rows) {
      const before = stateIn(status);
      const frozen = Object.freeze({ ...before, testRequest: before.testRequest && Object.freeze({ ...before.testRequest }), gap: before.gap && Object.freeze({ ...before.gap, discarded: Object.freeze([...before.gap.discarded]) }) });
      const copy = JSON.stringify(frozen);
      step(CONFIG, frozen, input);
      expect(JSON.stringify(frozen)).toBe(copy);
    }
  });
});

describe('logon', () => {
  it('sends EncryptMethod, HeartBtInt, the reset flag and the credentials, starting at 1', () => {
    const start = { ...initialSessionState(CONFIG, T0), nextOutSeq: 57, nextInSeq: 99 };
    const { state, actions } = step(CONFIG, start, { type: 'connected', now: T0, username: '1001', password: 'secret' });
    expect(sent(actions)).toEqual([
      { msgType: 'A', seqNum: 1, body: [[98, '0'], [108, '30'], [141, 'Y'], [553, '1001'], [554, 'secret']] },
    ]);
    expect(state.nextOutSeq).toBe(2);
    expect(state.nextInSeq).toBe(1);
  });

  it('keeps the password out of the state', () => {
    expect(JSON.stringify(stateIn('active'))).not.toContain('secret');
  });

  it('carries the server text when the logon is refused', () => {
    const { actions } = step(CONFIG, stateIn('logon-sent'), {
      type: 'message',
      now: T0,
      message: inbound('5', 1, [[58, 'InternalError: RET_INVALID_DATA']]),
    });
    expect(actions).toEqual([{ type: 'disconnect', reason: 'logon-rejected', text: 'InternalError: RET_INVALID_DATA' }]);
  });

  it('uses the heartbeat interval the server answers with', () => {
    const { state, actions } = step(CONFIG, stateIn('logon-sent'), {
      type: 'message',
      now: T0,
      message: inbound('A', 1, [[98, '0'], [108, '10'], [141, 'Y']]),
    });
    expect(state.heartbeatIntervalMs).toBe(10000);
    expect(actions).toContainEqual({ type: 'logged-on', heartbeatIntervalSec: 10 });
  });

  it('times out when no answer comes', () => {
    const waiting = stateIn('logon-sent');
    expect(step(CONFIG, waiting, { type: 'tick', now: T0 + 9999 }).actions).toEqual([]);
    const late = step(CONFIG, waiting, { type: 'tick', now: T0 + 10000 });
    expect(late.actions).toEqual([{ type: 'disconnect', reason: 'logon-timeout' }]);
    expect(late.state.status).toBe('disconnected');
  });

  describe('without a sequence reset', () => {
    const keep: SessionConfig = { ...CONFIG, resetSeqNum: false };
    const resumed = step(keep, initialSessionState(keep, T0, { nextOutSeq: 20, nextInSeq: 31 }), { type: 'connected', now: T0 });

    it('continues the numbering and leaves the flag out', () => {
      expect(sent(resumed.actions)).toEqual([{ msgType: 'A', seqNum: 20, body: [[98, '0'], [108, '30']] }]);
    });

    it('accepts a Logon with the expected number', () => {
      const { state, actions } = step(keep, resumed.state, { type: 'message', now: T0, message: inbound('A', 31) });
      expect(summary(actions)).toEqual(['logged-on']);
      expect(state.nextInSeq).toBe(32);
    });

    it('logs on and asks for a resend when the Logon number is too high', () => {
      const { state, actions } = step(keep, resumed.state, { type: 'message', now: T0, message: inbound('A', 35) });
      expect(summary(actions)).toEqual(['logged-on', 'send 2']);
      expect(sent(actions, '2')[0]!.body).toEqual([[7, '31'], [16, '0']]);
      expect(state.nextInSeq).toBe(31);
    });

    it('disconnects when the Logon number is too low', () => {
      const { actions } = step(keep, resumed.state, { type: 'message', now: T0, message: inbound('A', 12) });
      expect(summary(actions)).toEqual(['send 5', 'disconnect sequence-too-low']);
    });

    it('resets after all when the server sets the reset flag', () => {
      const { state, actions } = step(keep, resumed.state, { type: 'message', now: T0, message: inbound('A', 1, [[141, 'Y']]) });
      expect(summary(actions)).toEqual(['logged-on']);
      expect(state.nextInSeq).toBe(2);
    });
  });
});

describe('sequence numbers on what we send', () => {
  it('counts up by one for every message, administrative or not', () => {
    const { state, actions } = run(CONFIG, stateIn('active'), [
      { type: 'send', now: T0, msgType: 'D', body: ORDER },
      { type: 'message', now: T0, message: inbound('1', 2, [[112, 'x']]) },
      { type: 'send', now: T0, msgType: 'H', body: [[11, 'abc']] },
    ]);
    expect(sent(actions).map(out => [out.msgType, out.seqNum])).toEqual([['D', 2], ['0', 3], ['H', 4]]);
    expect(state.nextOutSeq).toBe(5);
  });

  it('answers a Test Request with a Heartbeat that echoes TestReqID', () => {
    const { actions } = step(CONFIG, stateIn('active'), { type: 'message', now: T0, message: inbound('1', 2, [[112, 'TEST-7']]) });
    expect(sent(actions)).toEqual([{ msgType: '0', seqNum: 2, body: [[112, 'TEST-7']] }]);
  });
});

describe('a gap in what we receive', () => {
  const gapped = step(CONFIG, stateIn('active'), { type: 'message', now: T0, message: inbound('8', 5, [[11, 'five']]) });

  it('asks once for everything from the expected number and holds the message back', () => {
    expect(sent(gapped.actions)).toEqual([{ msgType: '2', seqNum: 2, body: [[7, '2'], [16, '0']] }]);
    expect(summary(gapped.actions)).toEqual(['send 2']);
    expect(gapped.state.nextInSeq).toBe(2);
    expect(gapped.state.gap).toEqual({ from: 2, highestSeen: 5, requestedAt: T0, discarded: [{ seqNum: 5, msgType: '8' }], discardedMore: false });
  });

  it('does not ask again while the resend is on its way', () => {
    const more = step(CONFIG, gapped.state, { type: 'message', now: T0 + 5, message: inbound('8', 6) });
    expect(more.actions).toEqual([]);
    expect(more.state.gap?.highestSeen).toBe(6);
  });

  it('delivers resent messages in order, follows the gap fill, and closes the gap', () => {
    const dup: FixField[] = [[43, 'Y'], [122, '20260101-09:59:59.000']];
    const { state, actions } = run(CONFIG, gapped.state, [
      { type: 'message', now: T0 + 10, message: inbound('8', 2, [...dup, [11, 'two']]) },
      { type: 'message', now: T0 + 10, message: inbound('4', 3, [...dup, [123, 'Y'], [36, '5']]) },
      { type: 'message', now: T0 + 10, message: inbound('8', 5, [...dup, [11, 'five']]) },
      { type: 'message', now: T0 + 10, message: inbound('8', 6, [[11, 'six']]) },
    ]);
    const delivered = actions.flatMap(action => (action.type === 'deliver' ? [[action.message.get(11), action.possDup]] : []));
    expect(delivered).toEqual([['two', true], ['five', true], ['six', false]]);
    expect(state.gap).toBeNull();
    expect(state.nextInSeq).toBe(7);
    expect(sent(actions)).toEqual([]);
    // Numbers 3 and 4 were replaced by the gap fill. Nothing that had arrived was among them.
    expect(actions.filter(action => action.type === 'inbound-skipped')).toEqual([
      { type: 'inbound-skipped', why: 'not-resent', beginSeqNo: 3, endSeqNo: 4, discarded: [], discardedMore: false },
    ]);
  });

  it('says so when the server skips a message that had arrived and was held back', () => {
    const dup: FixField[] = [[43, 'Y'], [122, '20260101-09:59:59.000']];
    // Number 5 arrived ahead of sequence and was not passed on. The server
    // answers the Resend Request with one gap fill over 2 to 5.
    const { state, actions } = step(CONFIG, gapped.state, { type: 'message', now: T0 + 10, message: inbound('4', 2, [...dup, [123, 'Y'], [36, '6']]) });
    expect(actions).toEqual([
      { type: 'inbound-skipped', why: 'not-resent', beginSeqNo: 2, endSeqNo: 5, discarded: [{ seqNum: 5, msgType: '8' }], discardedMore: false },
    ]);
    expect(state.gap).toBeNull();
    expect(state.nextInSeq).toBe(6);
  });

  it('forgets a held-back message once the server has sent it again', () => {
    const dup: FixField[] = [[43, 'Y'], [122, '20260101-09:59:59.000']];
    const { state, actions } = run(CONFIG, gapped.state, [
      { type: 'message', now: T0 + 5, message: inbound('8', 6, [[11, 'six']]) },
      { type: 'message', now: T0 + 10, message: inbound('4', 2, [...dup, [123, 'Y'], [36, '5']]) },
      { type: 'message', now: T0 + 10, message: inbound('8', 5, [...dup, [11, 'five']]) },
    ]);
    expect(actions.filter(action => action.type === 'inbound-skipped')).toMatchObject([{ beginSeqNo: 2, endSeqNo: 4, discarded: [] }]);
    expect(state.gap).toEqual({ from: 2, highestSeen: 6, requestedAt: T0, discarded: [{ seqNum: 6, msgType: '8' }], discardedMore: false });
  });

  it('lists what was held back, leaving out messages that need nothing done later', () => {
    const { state } = run(CONFIG, gapped.state, [
      { type: 'message', now: T0, message: inbound('0', 6) },
      { type: 'message', now: T0, message: inbound('3', 7, [[45, '2']]) },
      { type: 'message', now: T0, message: inbound('AP', 8) },
      { type: 'message', now: T0, message: inbound('AP', 8) },
      { type: 'undecodable', now: T0, seqNum: 9 },
    ]);
    expect(state.gap?.discarded).toEqual([
      { seqNum: 5, msgType: '8' },
      { seqNum: 7, msgType: '3' },
      { seqNum: 8, msgType: 'AP' },
      { seqNum: 9, msgType: '?' },
    ]);
  });

  it('keeps the list of held-back messages short and says when it is cut', () => {
    const inputs: SessionInput[] = [];
    for (let seqNum = 6; seqNum < 206; seqNum += 1) inputs.push({ type: 'message', now: T0, message: inbound('W', seqNum) });
    const { state } = run(CONFIG, gapped.state, inputs);
    expect(state.gap?.discarded).toHaveLength(100);
    expect(state.gap?.discardedMore).toBe(true);
    expect(state.gap?.highestSeen).toBe(205);
  });

  it('gives up when the resend does not arrive in time', () => {
    expect(step(CONFIG, gapped.state, { type: 'tick', now: T0 + 29000 }).state.status).toBe('active');
    const late = step(CONFIG, gapped.state, { type: 'tick', now: T0 + 30000 });
    expect(late.actions).toEqual([
      { type: 'inbound-skipped', why: 'session-ended', beginSeqNo: 2, endSeqNo: 5, discarded: [{ seqNum: 5, msgType: '8' }], discardedMore: false },
      { type: 'disconnect', reason: 'resend-timeout' },
    ]);
  });

  it('says what was held back when the socket closes before the resend arrives', () => {
    const { state, actions } = step(CONFIG, gapped.state, { type: 'disconnected', now: T0 + 50 });
    expect(actions).toEqual([
      { type: 'inbound-skipped', why: 'session-ended', beginSeqNo: 2, endSeqNo: 5, discarded: [{ seqNum: 5, msgType: '8' }], discardedMore: false },
    ]);
    expect(state.gap).toBeNull();
  });

  it('answers a Test Request that arrives ahead of sequence at once, since nobody sends one twice', () => {
    const { state, actions } = step(CONFIG, stateIn('active'), { type: 'message', now: T0, message: inbound('1', 4, [[112, 'T1']]) });
    expect(sent(actions)).toEqual([
      { msgType: '0', seqNum: 2, body: [[112, 'T1']] },
      { msgType: '2', seqNum: 3, body: [[7, '2'], [16, '0']] },
    ]);
    expect(state.gap?.discarded).toEqual([]);
  });

  it('is what a garbled frame leads to: the frame is skipped, the next message opens the gap', () => {
    const { state, actions } = run(CONFIG, stateIn('active'), [
      { type: 'garbled', now: T0 },
      { type: 'message', now: T0, message: inbound('8', 3) },
    ]);
    expect(summary(actions)).toEqual(['warning', 'send 2']);
    expect(sent(actions, '2')[0]!.body).toEqual([[7, '2'], [16, '0']]);
    expect(state.nextInSeq).toBe(2);
  });

  it('still completes a Logout that arrives ahead of sequence', () => {
    const { actions } = step(CONFIG, stateIn('active'), { type: 'message', now: T0, message: inbound('5', 9, [[58, 'bye']]) });
    expect(summary(actions)).toEqual(['send 5', 'disconnect server-logout']);
  });
});

describe('a message that is framed correctly but cannot be decoded', () => {
  const broken = (seqNum: number | undefined): SessionInput => ({
    type: 'undecodable',
    now: T0,
    ...(seqNum === undefined ? {} : { seqNum }),
    msgType: '8',
    reason: '0',
    text: 'Tag at byte 70 is not a number',
  });

  it('in sequence is refused with a Reject and its number is counted', () => {
    const { state, actions } = step(CONFIG, stateIn('active'), broken(2));
    expect(sent(actions)).toEqual([
      { msgType: '3', seqNum: 2, body: [[45, '2'], [58, 'Tag at byte 70 is not a number'], [372, '8'], [373, '0']] },
    ]);
    expect(state.nextInSeq).toBe(3);
    // The message after it is in sequence: no gap.
    const after = step(CONFIG, state, { type: 'message', now: T0, message: inbound('8', 3) });
    expect(summary(after.actions)).toEqual(['deliver']);
  });

  it('leaves out what it does not know', () => {
    const { actions } = step(CONFIG, stateIn('active'), { type: 'undecodable', now: T0, seqNum: 2 });
    expect(sent(actions)[0]!.body).toEqual([[45, '2'], [58, 'The message could not be read']]);
  });

  it('ahead of sequence opens a gap like any other message', () => {
    const { state, actions } = step(CONFIG, stateIn('active'), broken(4));
    expect(sent(actions)).toEqual([{ msgType: '2', seqNum: 2, body: [[7, '2'], [16, '0']] }]);
    expect(state.nextInSeq).toBe(2);
  });

  it('closes a gap when it was the last message missing', () => {
    const gapped = step(CONFIG, stateIn('active'), { type: 'message', now: T0, message: inbound('8', 3) });
    const { state, actions } = run(CONFIG, gapped.state, [broken(2), { type: 'message', now: T0, message: inbound('8', 3, [[43, 'Y']]) }]);
    expect(summary(actions)).toEqual(['send 3', 'deliver']);
    expect(state.gap).toBeNull();
  });

  it('below the expected number is ignored', () => {
    const { state, actions } = step(CONFIG, stateIn('active'), broken(1));
    expect(summary(actions)).toEqual(['warning']);
    expect(state.nextInSeq).toBe(2);
    expect(state.status).toBe('active');
  });

  it('without a readable sequence number is treated like a garbled frame', () => {
    const { state, actions } = step(CONFIG, stateIn('active'), broken(undefined));
    expect(summary(actions)).toEqual(['warning']);
    expect(state.nextInSeq).toBe(2);
  });

  it('is not answered before the session is logged on', () => {
    expect(summary(step(CONFIG, stateIn('logon-sent'), broken(1)).actions)).toEqual(['warning']);
    expect(step(CONFIG, stateIn('disconnected'), broken(1)).actions).toEqual([]);
  });

  it('counts as proof of life', () => {
    const waiting = run(CONFIG, stateIn('active'), [{ type: 'tick', now: T0 + 36000 }]).state;
    expect(waiting.testRequest).not.toBeNull();
    expect(step(CONFIG, waiting, { ...broken(2), now: T0 + 37000 }).state.testRequest).toBeNull();
  });
});

describe('a sequence number lower than expected', () => {
  const ahead = run(CONFIG, stateIn('active'), [
    { type: 'message', now: T0, message: inbound('0', 2) },
    { type: 'message', now: T0, message: inbound('0', 3) },
  ]).state;

  it('without PossDupFlag ends the session with an explanation', () => {
    const { state, actions } = step(CONFIG, ahead, { type: 'message', now: T0, message: inbound('8', 2) });
    expect(sent(actions)).toEqual([
      // No Text (58): the documentation has it on the server's Logout only.
      { msgType: '5', seqNum: 2, body: [] },
    ]);
    expect(actions[1]).toEqual({ type: 'disconnect', reason: 'sequence-too-low', text: 'Received MsgSeqNum 2; expected 4' });
    expect(state.status).toBe('disconnected');
  });

  it('with PossDupFlag is a duplicate and is dropped quietly', () => {
    const { state, actions } = step(CONFIG, ahead, { type: 'message', now: T0, message: inbound('8', 2, [[43, 'Y']]) });
    expect(summary(actions)).toEqual(['warning']);
    expect(state.status).toBe('active');
    expect(state.nextInSeq).toBe(4);
  });
});

describe('Sequence Reset from the server', () => {
  const active = stateIn('active');

  it('gap fill in sequence moves the expected number forward', () => {
    const { state, actions } = step(CONFIG, active, { type: 'message', now: T0, message: inbound('4', 2, [[123, 'Y'], [36, '10']]) });
    expect(actions).toEqual([{ type: 'inbound-skipped', why: 'not-resent', beginSeqNo: 2, endSeqNo: 9, discarded: [], discardedMore: false }]);
    expect(state.nextInSeq).toBe(10);
  });

  it('gap fill ahead of sequence is itself a gap', () => {
    const { state, actions } = step(CONFIG, active, { type: 'message', now: T0, message: inbound('4', 4, [[123, 'Y'], [36, '10']]) });
    expect(summary(actions)).toEqual(['send 2']);
    expect(state.nextInSeq).toBe(2);
  });

  it('gap fill that would move backwards is rejected', () => {
    const { state, actions } = step(CONFIG, active, { type: 'message', now: T0, message: inbound('4', 2, [[123, 'Y'], [36, '2']]) });
    expect(sent(actions)[0]).toMatchObject({ msgType: '3' });
    expect(sent(actions)[0]!.body).toContainEqual([373, '5']);
    expect(sent(actions)[0]!.body).toContainEqual([45, '2']);
    expect(state.nextInSeq).toBe(3);
  });

  it('gap fill below the expected number needs PossDupFlag', () => {
    const later = step(CONFIG, active, { type: 'message', now: T0, message: inbound('0', 2) }).state;
    expect(summary(step(CONFIG, later, { type: 'message', now: T0, message: inbound('4', 2, [[123, 'Y'], [36, '9'], [43, 'Y']]) }).actions)).toEqual([]);
    expect(step(CONFIG, later, { type: 'message', now: T0, message: inbound('4', 2, [[123, 'Y'], [36, '9'], [43, 'Y']]) }).state.nextInSeq).toBe(3);
    expect(summary(step(CONFIG, later, { type: 'message', now: T0, message: inbound('4', 2, [[123, 'Y'], [36, '9']]) }).actions)).toEqual(['send 5', 'disconnect sequence-too-low']);
  });

  it('reset mode sets the expected number whatever its own number is', () => {
    const { state, actions } = step(CONFIG, active, { type: 'message', now: T0, message: inbound('4', 77, [[36, '40']]) });
    expect(actions).toEqual([{ type: 'inbound-skipped', why: 'not-resent', beginSeqNo: 2, endSeqNo: 39, discarded: [], discardedMore: false }]);
    expect(state.nextInSeq).toBe(40);
  });

  it('reset mode cannot lower the expected number', () => {
    const later = step(CONFIG, active, { type: 'message', now: T0, message: inbound('4', 2, [[36, '40']]) }).state;
    const { state, actions } = step(CONFIG, later, { type: 'message', now: T0, message: inbound('4', 1, [[123, 'N'], [36, '5']]) });
    expect(sent(actions)[0]).toMatchObject({ msgType: '3' });
    expect(sent(actions)[0]!.body).toContainEqual([371, '36']);
    expect(state.nextInSeq).toBe(40);
  });

  it('without NewSeqNo is rejected as missing a required tag', () => {
    const { actions } = step(CONFIG, active, { type: 'message', now: T0, message: inbound('4', 2) });
    expect(sent(actions)[0]!.body).toContainEqual([373, '1']);
    expect(sent(actions)[0]!.body).toContainEqual([371, '36']);
  });

  it('reset mode closes an open gap it jumps over', () => {
    const gapped = step(CONFIG, active, { type: 'message', now: T0, message: inbound('8', 5) }).state;
    const { state, actions } = step(CONFIG, gapped, { type: 'message', now: T0, message: inbound('4', 1, [[36, '6']]) });
    expect(state.gap).toBeNull();
    expect(state.nextInSeq).toBe(6);
    expect(actions).toMatchObject([{ type: 'inbound-skipped', beginSeqNo: 2, endSeqNo: 5, discarded: [{ seqNum: 5, msgType: '8' }] }]);
  });
});

describe('Resend Request from the server', () => {
  const busy = run(CONFIG, stateIn('active'), [
    { type: 'send', now: T0, msgType: 'D', body: ORDER },
    { type: 'send', now: T0, msgType: 'D', body: ORDER },
    { type: 'send', now: T0, msgType: 'H', body: [[11, 'abc']] },
  ]).state; // sent 1 (Logon), 2, 3, 4; next is 5

  it('is answered with one gap fill over the whole range, never with the orders themselves', () => {
    const { state, actions } = step(CONFIG, busy, { type: 'message', now: T0, message: inbound('2', 2, [[7, '2'], [16, '0']]) });
    expect(sent(actions)).toEqual([
      { msgType: '4', seqNum: 2, possDup: true, body: [[123, 'Y'], [36, '5']] },
    ]);
    expect(actions[1]).toEqual({ type: 'outbound-gap-fill', beginSeqNo: 2, endSeqNo: 4 });
    // The gap fill reuses number 2; the next new message is still 5.
    expect(state.nextOutSeq).toBe(5);
  });

  it('is answered even when it arrives ahead of sequence, and the gap is requested too', () => {
    const { actions } = step(CONFIG, busy, { type: 'message', now: T0, message: inbound('2', 6, [[7, '3'], [16, '0']]) });
    expect(summary(actions)).toEqual(['send 4', 'outbound-gap-fill', 'send 2']);
  });

  it('for a range that ends before the last message sent fills only that range', () => {
    const { state, actions } = step(CONFIG, busy, { type: 'message', now: T0, message: inbound('2', 2, [[7, '2'], [16, '2']]) });
    expect(actions).toEqual([
      { type: 'send', out: { msgType: '4', seqNum: 2, possDup: true, body: [[123, 'Y'], [36, '3']] } },
      { type: 'outbound-gap-fill', beginSeqNo: 2, endSeqNo: 2 },
    ]);
    expect(state.nextOutSeq).toBe(5);
  });

  it.each([
    ['is missing', []],
    ['is past the last message sent', [[16, '99']]],
    ['is the last message sent', [[16, '4']]],
  ] as Array<[string, FixField[]]>)('whose EndSeqNo %s is filled up to the last message sent', (_name, end) => {
    const { actions } = step(CONFIG, busy, { type: 'message', now: T0, message: inbound('2', 2, [[7, '3'], ...end]) });
    expect(sent(actions)[0]).toMatchObject({ msgType: '4', seqNum: 3, body: [[123, 'Y'], [36, '5']] });
    expect(actions[1]).toEqual({ type: 'outbound-gap-fill', beginSeqNo: 3, endSeqNo: 4 });
  });

  it('whose EndSeqNo lies before BeginSeqNo is rejected', () => {
    const { actions } = step(CONFIG, busy, { type: 'message', now: T0, message: inbound('2', 2, [[7, '3'], [16, '2']]) });
    expect(summary(actions)).toEqual(['send 3']);
    expect(sent(actions)[0]!.body).toContainEqual([371, '16']);
    expect(sent(actions)[0]!.body).toContainEqual([373, '5']);
  });

  it('for numbers not sent yet is not answered, and is reported', () => {
    const { actions } = step(CONFIG, busy, { type: 'message', now: T0, message: inbound('2', 2, [[7, '5'], [16, '0']]) });
    expect(actions).toEqual([{ type: 'resend-request-ignored', beginSeqNo: 5, nextOutSeq: 5 }]);
  });

  it('without BeginSeqNo is rejected', () => {
    const { actions } = step(CONFIG, busy, { type: 'message', now: T0, message: inbound('2', 2, [[16, '0']]) });
    expect(sent(actions)[0]!.body).toContainEqual([373, '1']);
  });
});

describe('heartbeats and silence', () => {
  const active = stateIn('active'); // last sent and last received at T0

  it('sends a Heartbeat after an interval without sending', () => {
    expect(step(CONFIG, active, { type: 'tick', now: T0 + 29999 }).actions).toEqual([]);
    const { actions } = step(CONFIG, active, { type: 'tick', now: T0 + 30000 });
    expect(sent(actions)).toEqual([{ msgType: '0', seqNum: 2, body: [] }]);
  });

  it('does not send a Heartbeat while other messages are going out', () => {
    const { actions } = run(CONFIG, active, [
      { type: 'send', now: T0 + 20000, msgType: 'H', body: [[11, 'x']] },
      { type: 'message', now: T0 + 20000, message: inbound('0', 2) },
      { type: 'tick', now: T0 + 49999 },
    ]);
    expect(sent(actions).map(out => out.msgType)).toEqual(['H']);
  });

  it('sends a Test Request after the interval plus 20 percent of silence', () => {
    const quiet = step(CONFIG, active, { type: 'tick', now: T0 + 30000 }).state; // heartbeat sent
    expect(sent(step(CONFIG, quiet, { type: 'tick', now: T0 + 35999 }).actions)).toEqual([]);
    const { state, actions } = step(CONFIG, quiet, { type: 'tick', now: T0 + 36000 });
    expect(sent(actions)).toEqual([{ msgType: '1', seqNum: 3, body: [[112, '1']] }]);
    expect(state.testRequest).toEqual({ id: '1', sentAt: T0 + 36000 });
  });

  it('disconnects when the Test Request goes unanswered for as long again', () => {
    const { state, actions } = run(CONFIG, active, [
      { type: 'tick', now: T0 + 36000 },
      { type: 'tick', now: T0 + 71999 },
      { type: 'tick', now: T0 + 72000 },
    ]);
    expect(actions[actions.length - 1]).toEqual({ type: 'disconnect', reason: 'heartbeat-timeout' });
    expect(sent(actions, '1')).toHaveLength(1);
    expect(state.status).toBe('disconnected');
  });

  it('takes any message as proof of life, not only the matching Heartbeat', () => {
    const { state, actions } = run(CONFIG, active, [
      { type: 'tick', now: T0 + 36000 },
      { type: 'message', now: T0 + 40000, message: inbound('W', 2) },
      { type: 'tick', now: T0 + 72000 },
    ]);
    expect(state.status).toBe('active');
    expect(state.testRequest).toBeNull();
    expect(summary(actions)).not.toContain('disconnect heartbeat-timeout');
  });

  it('numbers its Test Requests upwards', () => {
    const { actions } = run(CONFIG, active, [
      { type: 'tick', now: T0 + 36000 },
      { type: 'message', now: T0 + 37000, message: inbound('0', 2, [[112, '1']]) },
      { type: 'tick', now: T0 + 80000 },
    ]);
    expect(sent(actions, '1').map(out => out.body)).toEqual([[[112, '1']], [[112, '2']]]);
  });

  it('does none of this when the interval is 0', () => {
    const off: SessionConfig = { ...CONFIG, heartbeatIntervalSec: 0 };
    const { state, actions } = step(off, stateIn('active', off), { type: 'tick', now: T0 + 10_000_000 });
    expect(actions).toEqual([]);
    expect(state.status).toBe('active');
  });
});

describe('logout', () => {
  it('waits for the confirmation and then disconnects', () => {
    const { state, actions } = run(CONFIG, stateIn('active'), [
      { type: 'logout', now: T0 },
      { type: 'message', now: T0 + 50, message: inbound('5', 2) },
    ]);
    expect(summary(actions)).toEqual(['send 5', 'disconnect logged-out']);
    expect(state.status).toBe('disconnected');
  });

  it('gives up waiting after the logout timeout', () => {
    const waiting = stateIn('logout-sent');
    expect(step(CONFIG, waiting, { type: 'tick', now: T0 + 4999 }).actions).toEqual([]);
    expect(step(CONFIG, waiting, { type: 'tick', now: T0 + 5000 }).actions).toEqual([{ type: 'disconnect', reason: 'logout-timeout' }]);
  });

  it('started by the server is confirmed and carries its text', () => {
    const { actions } = step(CONFIG, stateIn('active'), { type: 'message', now: T0, message: inbound('5', 2, [[58, 'Session closed by the server']]) });
    expect(sent(actions)).toEqual([{ msgType: '5', seqNum: 2, body: [] }]);
    expect(actions[1]).toEqual({ type: 'disconnect', reason: 'server-logout', text: 'Session closed by the server' });
  });
});

describe('a Logout this side sends', () => {
  it('never carries Text (58), which the documentation gives to the server alone', () => {
    const active = stateIn('active');
    const later = step(CONFIG, active, { type: 'message', now: T0, message: inbound('0', 2) }).state;
    const cases: SessionStep[] = [
      step(CONFIG, active, { type: 'logout', now: T0 }),
      step(CONFIG, active, { type: 'message', now: T0, message: inbound('5', 2, [[58, 'bye']]) }),
      step(CONFIG, later, { type: 'message', now: T0, message: inbound('8', 2) }),
      step(CONFIG, later, { type: 'message', now: T0, message: inbound('4', 2, [[123, 'Y'], [36, '9']]) }),
      step(CONFIG, active, { type: 'message', now: T0, message: inbound('8', 2, [], { 56: 'demo.sim.9999' }) }),
      step(CONFIG, active, { type: 'message', now: T0, message: inbound('8', 2, [], { 8: 'FIX.4.2' }) }),
    ];
    for (const { actions } of cases) {
      expect(sent(actions, '5')).toHaveLength(1);
      expect(sent(actions, '5')[0]!.body).toEqual([]);
    }
    // The reason is not lost: it goes to the application instead.
    expect(cases[2]!.actions.at(-1)).toMatchObject({ type: 'disconnect', text: expect.stringContaining('expected 3') });
    expect(cases[5]!.actions.at(-1)).toMatchObject({ type: 'disconnect', text: expect.stringContaining('BeginString') });
  });
});

describe('messages that are not for this session', () => {
  it('rejects a wrong CompID and ends the session', () => {
    const { state, actions } = step(CONFIG, stateIn('active'), { type: 'message', now: T0, message: inbound('8', 2, [], { 56: 'demo.sim.9999' }) });
    expect(summary(actions)).toEqual(['send 3', 'send 5', 'disconnect compid-mismatch']);
    expect(sent(actions, '3')[0]!.body).toContainEqual([373, '9']);
    expect(state.status).toBe('disconnected');
  });

  it('compares CompIDs without regard to case', () => {
    const { actions } = step(CONFIG, stateIn('active'), { type: 'message', now: T0, message: inbound('8', 2, [], { 49: 'cServer', 56: 'Demo.Sim.1001' }) });
    expect(summary(actions)).toEqual(['deliver']);
  });

  it('ends the session on a wrong BeginString or a missing MsgSeqNum', () => {
    const wrongVersion = step(CONFIG, stateIn('active'), { type: 'message', now: T0, message: inbound('8', 2, [], { 8: 'FIX.4.2' }) });
    expect(summary(wrongVersion.actions)).toEqual(['send 5', 'disconnect invalid-message']);
    const noSeq = step(CONFIG, stateIn('active'), { type: 'message', now: T0, message: new FixMessage([[8, 'FIX.4.4'], [35, '8'], [49, 'CSERVER'], [56, 'demo.sim.1001']]) });
    expect(summary(noSeq.actions)).toEqual(['send 5', 'disconnect invalid-message']);
  });
});

describe('buildOutboundFields', () => {
  const ids = { senderCompId: 'demo.sim.1001', targetCompId: 'CSERVER', senderSubId: 'TRADE', targetSubId: 'TRADE' };
  const now = Date.UTC(2026, 0, 1, 10, 0, 0, 5);

  it('puts the header in the order of the Standard Header table of the Rules of Engagement', () => {
    const fields = buildOutboundFields(ids, { msgType: 'D', seqNum: 7, body: ORDER }, now);
    expect(fields).toEqual([
      [35, 'D'],
      [49, 'demo.sim.1001'],
      [56, 'CSERVER'],
      [57, 'TRADE'],
      [50, 'TRADE'],
      [34, '7'],
      [52, '20260101-10:00:00.005'],
      [11, 'abc'],
      [55, '1'],
    ]);
    expect(decodeMessage(encodeMessage(fields)).seqNum).toBe(7);
  });

  it('marks a possible duplicate with PossDupFlag and OrigSendingTime', () => {
    const fields = buildOutboundFields(ids, { msgType: '4', seqNum: 2, possDup: true, body: [[123, 'Y'], [36, '5']] }, now);
    expect(fields.slice(7)).toEqual([[43, 'Y'], [122, '20260101-10:00:00.005'], [123, 'Y'], [36, '5']]);
  });
});
