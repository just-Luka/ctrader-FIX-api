import { formatUtcTimestamp } from '../codec/time.js';
import type { FixField, FixMessage } from '../codec/message.js';
import { BEGIN_STRING, MsgType, Tag } from '../codec/tags.js';

/**
 * The FIX session of an initiator (the client side) as a pure state machine.
 *
 * `step(config, state, input)` returns the next state and a list of actions.
 * It reads no clock, opens no socket and keeps no hidden state: the time is
 * part of every input, and sending bytes is something the caller does when it
 * sees a `send` action. That makes every path testable as a table.
 *
 * The rules follow FIX 4.4 where Spotware's documentation uses them. Choices
 * made where that documentation is silent are listed in docs/protocol-notes.md.
 */

export type SessionStatus = 'disconnected' | 'logon-sent' | 'active' | 'logout-sent';

export interface SessionConfig {
  /** Our SenderCompID (49); inbound messages must carry it as TargetCompID (56). */
  readonly senderCompId: string;
  /** The server's CompID (56 on what we send, 49 on what we receive). */
  readonly targetCompId: string;
  /** HeartBtInt (108) in whole seconds. 0 turns heartbeats and silence checks off. */
  readonly heartbeatIntervalSec: number;
  /** Send ResetSeqNumFlag (141=Y) and start both directions at 1. */
  readonly resetSeqNum: boolean;
  /** How long to wait for the answer to Logon. */
  readonly logonTimeoutMs: number;
  /** How long to wait for the answer to Logout. */
  readonly logoutTimeoutMs: number;
  /** How long to wait for a requested resend to close a gap. */
  readonly resendTimeoutMs: number;
}

export interface SessionState {
  readonly status: SessionStatus;
  /** Sequence number the next message we send will carry. */
  readonly nextOutSeq: number;
  /** Sequence number we expect on the next message we receive. */
  readonly nextInSeq: number;
  /** Agreed heartbeat interval in milliseconds. */
  readonly heartbeatIntervalMs: number;
  /** When `status` last changed. */
  readonly statusSince: number;
  readonly lastSentAt: number;
  readonly lastReceivedAt: number;
  /** The TestRequest we are waiting on, if any. */
  readonly testRequest: { readonly id: string; readonly sentAt: number } | null;
  /** Counter behind TestReqID, which the documentation wants incremental. */
  readonly testRequestCount: number;
  /**
   * An open gap in what we received: we asked for a resend from `from` and
   * have seen sequence numbers up to `highestSeen`.
   */
  readonly gap: {
    readonly from: number;
    readonly highestSeen: number;
    readonly requestedAt: number;
    /**
     * Messages that arrived ahead of sequence and were not passed on, because
     * the resend is expected to bring them again. At most
     * `MAX_DISCARDED_LISTED` are listed.
     */
    readonly discarded: readonly DiscardedMessage[];
    /** True when more were held back than `discarded` lists. */
    readonly discardedMore: boolean;
  } | null;
}

/** A message that arrived ahead of sequence and was not passed on. */
export interface DiscardedMessage {
  readonly seqNum: number;
  /** MsgType (35), or `?` when it could not be read. */
  readonly msgType: string;
}

/** How many held-back messages a gap lists by number. */
export const MAX_DISCARDED_LISTED = 100;

/**
 * Message types that are not listed as held back: they are answered when they
 * arrive (TestRequest, ResendRequest) or leave nothing to do later (Heartbeat,
 * SequenceReset).
 */
const NOT_LISTED: ReadonlySet<string> = new Set([
  MsgType.Heartbeat,
  MsgType.TestRequest,
  MsgType.ResendRequest,
  MsgType.SequenceReset,
]);

export type DisconnectReason =
  /** The server answered Logon with Logout; `text` is its Text (58). */
  | 'logon-rejected'
  /** No answer to Logon in time. */
  | 'logon-timeout'
  /** Something other than Logon or Logout answered our Logon. */
  | 'unexpected-message'
  /** We sent Logout and the server confirmed it. */
  | 'logged-out'
  /** We sent Logout and no confirmation came in time. */
  | 'logout-timeout'
  /** The server sent Logout on its own; `text` is its Text (58). */
  | 'server-logout'
  /** Nothing was received, and a TestRequest went unanswered. */
  | 'heartbeat-timeout'
  /** A message arrived with a sequence number lower than expected and without PossDupFlag. */
  | 'sequence-too-low'
  /** A requested resend did not close the gap in time. */
  | 'resend-timeout'
  /** SenderCompID or TargetCompID of a received message is not ours. */
  | 'compid-mismatch'
  /** A received message has no usable BeginString or MsgSeqNum. */
  | 'invalid-message';

/** A message for the caller to put on the wire. */
export interface OutboundMessage {
  readonly msgType: string;
  readonly seqNum: number;
  /** Body fields, in sending order, without the standard header. */
  readonly body: readonly FixField[];
  /** Send with PossDupFlag (43=Y) and OrigSendingTime (122). */
  readonly possDup?: boolean;
}

export type SessionInput =
  /** The socket is open: send Logon. Credentials travel here, not in the state. */
  | { type: 'connected'; now: number; username?: string; password?: string }
  /** A whole, verified message arrived. */
  | { type: 'message'; now: number; message: FixMessage }
  /** A frame arrived that failed its length or checksum check. */
  | { type: 'garbled'; now: number }
  /**
   * A frame arrived whose length and checksum are right but which cannot be
   * decoded. `seqNum` and `msgType` are what could be read from it all the
   * same; `reason` is the SessionRejectReason (373) that fits.
   */
  | { type: 'undecodable'; now: number; seqNum?: number; msgType?: string; reason?: string; text?: string }
  /** The application wants to send a message. */
  | { type: 'send'; now: number; msgType: string; body: readonly FixField[] }
  /** Time has passed. Feed this regularly. */
  | { type: 'tick'; now: number }
  /** The application wants to end the session. */
  | { type: 'logout'; now: number }
  /** The socket closed. */
  | { type: 'disconnected'; now: number };

export type SessionAction =
  | { type: 'send'; out: OutboundMessage }
  /** An application message, in sequence, for the layer above. */
  | { type: 'deliver'; message: FixMessage; possDup: boolean }
  /** The server accepted our Logon. */
  | { type: 'logged-on'; heartbeatIntervalSec: number }
  /** The server sent a session-level Reject (35=3). */
  | {
      type: 'session-reject';
      refSeqNum?: number;
      refTagId?: number;
      refMsgType?: string;
      reason?: string;
      text?: string;
    }
  /**
   * The server asked us to resend `beginSeqNo..endSeqNo`. We answered with a
   * gap fill instead: nothing in that range is sent a second time.
   */
  | { type: 'outbound-gap-fill'; beginSeqNo: number; endSeqNo: number }
  /**
   * The server asked for messages from `beginSeqNo` on, but the next number
   * this side will use is `nextOutSeq`: there is nothing to send again, and
   * the two sides disagree about what was sent. Nothing was answered.
   */
  | { type: 'resend-request-ignored'; beginSeqNo: number; nextOutSeq: number }
  /**
   * The messages numbered `beginSeqNo..endSeqNo` will never be delivered.
   * `not-resent`: the server moved past them with a SequenceReset.
   * `session-ended`: the session ended while a resend was still awaited.
   * `discarded` lists those of them that did arrive, ahead of sequence, and
   * were held back for the resend.
   */
  | {
      type: 'inbound-skipped';
      why: 'not-resent' | 'session-ended';
      beginSeqNo: number;
      endSeqNo: number;
      discarded: DiscardedMessage[];
      discardedMore: boolean;
    }
  /** Close the socket. The session is over. */
  | { type: 'disconnect'; reason: DisconnectReason; text?: string }
  /** A `send` input came while the session was not active; nothing was sent. */
  | { type: 'send-refused'; msgType: string; status: SessionStatus }
  /** Something worth logging that needs no reaction. */
  | { type: 'warning'; text: string };

export interface SessionStep {
  state: SessionState;
  actions: SessionAction[];
}

/** The state before the socket is open. */
export function initialSessionState(
  config: SessionConfig,
  now = 0,
  sequence: { nextOutSeq?: number; nextInSeq?: number } = {},
): SessionState {
  return {
    status: 'disconnected',
    nextOutSeq: sequence.nextOutSeq ?? 1,
    nextInSeq: sequence.nextInSeq ?? 1,
    heartbeatIntervalMs: config.heartbeatIntervalSec * 1000,
    statusSince: now,
    lastSentAt: now,
    lastReceivedAt: now,
    testRequest: null,
    testRequestCount: 0,
    gap: null,
  };
}

/** Silence allowed before a TestRequest: the interval plus 20 percent, as FIX suggests. */
function grace(heartbeatIntervalMs: number): number {
  return heartbeatIntervalMs + heartbeatIntervalMs / 5;
}

type Draft = { -readonly [K in keyof SessionState]: SessionState[K] };

function safeInt(message: FixMessage, tag: number): number | undefined {
  try {
    return message.getInt(tag);
  } catch {
    return undefined;
  }
}

function sameId(a: string | undefined, b: string): boolean {
  return a !== undefined && a.toLowerCase() === b.toLowerCase();
}

export function step(config: SessionConfig, state: SessionState, input: SessionInput): SessionStep {
  const s: Draft = { ...state };
  const actions: SessionAction[] = [];
  const now = input.now;

  const send = (msgType: string, body: readonly FixField[]): number => {
    const seqNum = s.nextOutSeq;
    s.nextOutSeq = seqNum + 1;
    s.lastSentAt = now;
    actions.push({ type: 'send', out: { msgType, seqNum, body } });
    return seqNum;
  };
  const setStatus = (status: SessionStatus): void => {
    s.status = status;
    s.statusSince = now;
  };
  /** The session is ending with a resend still awaited: what was held back for it is lost. */
  const abandonGap = (): void => {
    if (s.gap === null) return;
    actions.push({
      type: 'inbound-skipped',
      why: 'session-ended',
      beginSeqNo: s.nextInSeq,
      endSeqNo: s.gap.highestSeen,
      discarded: [...s.gap.discarded],
      discardedMore: s.gap.discardedMore,
    });
    s.gap = null;
  };
  const disconnect = (reason: DisconnectReason, text?: string): void => {
    setStatus('disconnected');
    s.testRequest = null;
    abandonGap();
    actions.push(text === undefined ? { type: 'disconnect', reason } : { type: 'disconnect', reason, text });
  };
  /** Call whenever `nextInSeq` has moved: drops what has been delivered since, and the gap once it is filled. */
  const closeGapIfFilled = (): void => {
    if (s.gap === null) return;
    if (s.nextInSeq > s.gap.highestSeen) {
      s.gap = null;
    } else if (s.gap.discarded.some(entry => entry.seqNum < s.nextInSeq)) {
      s.gap = { ...s.gap, discarded: s.gap.discarded.filter(entry => entry.seqNum >= s.nextInSeq) };
    }
  };
  /**
   * A message arrived ahead of sequence: ask once for everything from the
   * expected number on. `heldBack` is the type of that message when it is
   * dropped in the expectation that the resend brings it again.
   */
  const openGap = (seqNum: number, heldBack?: string): void => {
    if (s.gap === null) {
      s.gap = { from: s.nextInSeq, highestSeen: seqNum, requestedAt: now, discarded: [], discardedMore: false };
      // EndSeqNo 0 means "everything after BeginSeqNo" in FIX 4.4.
      send(MsgType.ResendRequest, [
        [Tag.BeginSeqNo, String(s.nextInSeq)],
        [Tag.EndSeqNo, '0'],
      ]);
    } else if (seqNum > s.gap.highestSeen) {
      s.gap = { ...s.gap, highestSeen: seqNum };
    }
    if (heldBack === undefined || NOT_LISTED.has(heldBack)) return;
    if (s.gap.discarded.some(entry => entry.seqNum === seqNum)) return;
    s.gap =
      s.gap.discarded.length >= MAX_DISCARDED_LISTED
        ? { ...s.gap, discardedMore: true }
        : { ...s.gap, discarded: [...s.gap.discarded, { seqNum, msgType: heldBack }] };
  };
  /**
   * The server moved the expected number to `newSeqNo` with a SequenceReset:
   * what lies before it will not come (again).
   */
  const skipTo = (newSeqNo: number): void => {
    const gap = s.gap;
    actions.push({
      type: 'inbound-skipped',
      why: 'not-resent',
      beginSeqNo: s.nextInSeq,
      endSeqNo: newSeqNo - 1,
      discarded: gap === null ? [] : gap.discarded.filter(entry => entry.seqNum < newSeqNo),
      // The part of the list that was cut lies at its end, so it is behind
      // the new number only when the whole gap is.
      discardedMore: gap !== null && gap.discardedMore && newSeqNo > gap.highestSeen,
    });
    s.nextInSeq = newSeqNo;
    closeGapIfFilled();
  };
  /** The server wants messages again. Orders are never sent twice: fill the range with a gap fill. */
  const answerResendRequest = (message: FixMessage): void => {
    const begin = safeInt(message, Tag.BeginSeqNo);
    if (begin === undefined || begin < 1) {
      send(MsgType.Reject, [
        [Tag.RefSeqNum, String(message.seqNum ?? 0)],
        [Tag.Text, 'Required tag missing'],
        [Tag.RefTagID, String(Tag.BeginSeqNo)],
        [Tag.RefMsgType, MsgType.ResendRequest],
        [Tag.SessionRejectReason, '1'],
      ]);
      return;
    }
    if (begin >= s.nextOutSeq) {
      actions.push({ type: 'resend-request-ignored', beginSeqNo: begin, nextOutSeq: s.nextOutSeq });
      return;
    }
    // EndSeqNo (16): 0, or a number not sent yet, means "up to the last one".
    const end = safeInt(message, Tag.EndSeqNo);
    const last = end === undefined || end === 0 || end >= s.nextOutSeq ? s.nextOutSeq - 1 : end;
    if (last < begin) {
      send(MsgType.Reject, [
        [Tag.RefSeqNum, String(message.seqNum ?? 0)],
        [Tag.Text, `EndSeqNo ${last} lies before BeginSeqNo ${begin}`],
        [Tag.RefTagID, String(Tag.EndSeqNo)],
        [Tag.RefMsgType, MsgType.ResendRequest],
        [Tag.SessionRejectReason, '5'],
      ]);
      return;
    }
    // A gap fill carries the sequence number of the first message it replaces
    // and does not use up a new one. It covers the range that was asked for
    // and no more: what lies after it is not declared "not sent again".
    s.lastSentAt = now;
    actions.push({
      type: 'send',
      out: {
        msgType: MsgType.SequenceReset,
        seqNum: begin,
        possDup: true,
        body: [
          [Tag.GapFillFlag, 'Y'],
          [Tag.NewSeqNo, String(last + 1)],
        ],
      },
    });
    actions.push({ type: 'outbound-gap-fill', beginSeqNo: begin, endSeqNo: last });
  };
  const handleLogout = (message: FixMessage): void => {
    const text = message.get(Tag.Text);
    if (s.status === 'logout-sent') {
      disconnect('logged-out', text);
    } else {
      send(MsgType.Logout, []);
      disconnect('server-logout', text);
    }
  };

  switch (input.type) {
    case 'connected': {
      if (config.resetSeqNum) {
        s.nextOutSeq = 1;
        s.nextInSeq = 1;
      }
      s.heartbeatIntervalMs = config.heartbeatIntervalSec * 1000;
      s.lastReceivedAt = now;
      s.testRequest = null;
      s.gap = null;
      setStatus('logon-sent');
      const body: FixField[] = [
        [Tag.EncryptMethod, '0'],
        [Tag.HeartBtInt, String(config.heartbeatIntervalSec)],
      ];
      if (config.resetSeqNum) body.push([Tag.ResetSeqNumFlag, 'Y']);
      if (input.username !== undefined) body.push([Tag.Username, input.username]);
      if (input.password !== undefined) body.push([Tag.Password, input.password]);
      send(MsgType.Logon, body);
      break;
    }

    case 'send': {
      if (s.status !== 'active') {
        actions.push({ type: 'send-refused', msgType: input.msgType, status: s.status });
        break;
      }
      send(input.msgType, input.body);
      break;
    }

    case 'logout': {
      if (s.status === 'active') {
        send(MsgType.Logout, []);
        setStatus('logout-sent');
      } else if (s.status === 'logon-sent') {
        disconnect('logged-out');
      }
      break;
    }

    case 'disconnected': {
      setStatus('disconnected');
      s.testRequest = null;
      abandonGap();
      break;
    }

    case 'garbled': {
      // FIX: a garbled message is ignored and the expected sequence number is
      // left alone, so the next good message shows up as a gap. The bytes
      // still prove that the line is alive.
      if (s.status !== 'disconnected') {
        s.lastReceivedAt = now;
        actions.push({ type: 'warning', text: 'A garbled frame was ignored' });
      }
      break;
    }

    case 'undecodable': {
      if (s.status === 'disconnected') break;
      s.lastReceivedAt = now;
      s.testRequest = null;
      const seqNum = input.seqNum;
      if (seqNum === undefined || s.status === 'logon-sent') {
        // Nothing says which number it used up: all that can be done is what
        // is done for a garbled frame.
        actions.push({ type: 'warning', text: 'A message that could not be read was ignored' });
        break;
      }
      if (seqNum > s.nextInSeq) {
        openGap(seqNum, input.msgType ?? '?');
        break;
      }
      if (seqNum < s.nextInSeq) {
        actions.push({ type: 'warning', text: `An unreadable message with the old number ${seqNum} was ignored` });
        break;
      }
      // "Refused messages must be recorded and an increment must be applied
      // to the incoming sequence number." (Rules of Engagement, Reject)
      s.nextInSeq = seqNum + 1;
      closeGapIfFilled();
      const body: FixField[] = [
        [Tag.RefSeqNum, String(seqNum)],
        [Tag.Text, input.text ?? 'The message could not be read'],
      ];
      if (input.msgType !== undefined) body.push([Tag.RefMsgType, input.msgType]);
      if (input.reason !== undefined) body.push([Tag.SessionRejectReason, input.reason]);
      send(MsgType.Reject, body);
      break;
    }

    case 'tick': {
      if (s.status === 'logon-sent') {
        if (now - s.statusSince >= config.logonTimeoutMs) disconnect('logon-timeout');
        break;
      }
      if (s.status === 'logout-sent') {
        if (now - s.statusSince >= config.logoutTimeoutMs) disconnect('logout-timeout');
        break;
      }
      if (s.status !== 'active') break;
      if (s.gap !== null && now - s.gap.requestedAt >= config.resendTimeoutMs) {
        disconnect('resend-timeout');
        break;
      }
      const interval = s.heartbeatIntervalMs;
      if (interval <= 0) break;
      if (s.testRequest !== null) {
        if (now - s.testRequest.sentAt >= grace(interval)) {
          disconnect('heartbeat-timeout');
          break;
        }
      } else if (now - s.lastReceivedAt >= grace(interval)) {
        const id = String(s.testRequestCount + 1);
        s.testRequestCount += 1;
        s.testRequest = { id, sentAt: now };
        send(MsgType.TestRequest, [[Tag.TestReqID, id]]);
      }
      if (now - s.lastSentAt >= interval) send(MsgType.Heartbeat, []);
      break;
    }

    case 'message': {
      const message = input.message;
      if (s.status === 'disconnected') {
        actions.push({ type: 'warning', text: 'A message arrived while disconnected and was ignored' });
        break;
      }
      // Any traffic proves the line is alive. Spotware notes that the quote
      // session may not answer with heartbeats while prices are streaming.
      s.lastReceivedAt = now;
      s.testRequest = null;

      const msgType = message.msgType;
      const seqNum = message.seqNum;
      if (message.get(Tag.BeginString) !== BEGIN_STRING || seqNum === undefined || msgType === '') {
        // A Logout from this side never carries Text (58): the Rules of
        // Engagement list it as "Used only for cTrader-to-client messages".
        // The reason goes to the application with the disconnect instead.
        send(MsgType.Logout, []);
        disconnect('invalid-message', 'A message without a valid BeginString, MsgType or MsgSeqNum was received');
        break;
      }
      if (
        !sameId(message.get(Tag.SenderCompID), config.targetCompId) ||
        !sameId(message.get(Tag.TargetCompID), config.senderCompId)
      ) {
        if (s.status === 'active') {
          send(MsgType.Reject, [
            [Tag.RefSeqNum, String(seqNum)],
            [Tag.Text, 'CompID problem'],
            [Tag.RefMsgType, msgType],
            [Tag.SessionRejectReason, '9'],
          ]);
          send(MsgType.Logout, []);
        }
        disconnect(
          'compid-mismatch',
          `Received SenderCompID ${message.get(Tag.SenderCompID) ?? '(none)'} and TargetCompID ` +
            `${message.get(Tag.TargetCompID) ?? '(none)'}; expected ${config.targetCompId} and ${config.senderCompId}`,
        );
        break;
      }
      const possDup = message.get(Tag.PossDupFlag) === 'Y';

      // --- Waiting for the answer to our Logon -----------------------------
      if (s.status === 'logon-sent') {
        if (msgType === MsgType.Logout) {
          disconnect('logon-rejected', message.get(Tag.Text));
          break;
        }
        if (msgType !== MsgType.Logon) {
          disconnect('unexpected-message', `Expected Logon (35=A) but received 35=${msgType}`);
          break;
        }
        const serverReset = message.get(Tag.ResetSeqNumFlag) === 'Y';
        const interval = safeInt(message, Tag.HeartBtInt);
        if (interval !== undefined && interval >= 0 && interval * 1000 !== s.heartbeatIntervalMs) {
          actions.push({
            type: 'warning',
            text: `The server answered with HeartBtInt ${interval}; using it instead of ${config.heartbeatIntervalSec}`,
          });
          s.heartbeatIntervalMs = interval * 1000;
        }
        if (config.resetSeqNum || serverReset) {
          if (seqNum !== 1) {
            actions.push({ type: 'warning', text: `Logon after a sequence reset carried MsgSeqNum ${seqNum}, not 1` });
          }
          s.nextInSeq = seqNum + 1;
          setStatus('active');
          actions.push({ type: 'logged-on', heartbeatIntervalSec: s.heartbeatIntervalMs / 1000 });
          break;
        }
        if (seqNum < s.nextInSeq && !possDup) {
          send(MsgType.Logout, []);
          disconnect('sequence-too-low', `Logon carried MsgSeqNum ${seqNum}; expected ${s.nextInSeq}`);
          break;
        }
        setStatus('active');
        actions.push({ type: 'logged-on', heartbeatIntervalSec: s.heartbeatIntervalMs / 1000 });
        if (seqNum > s.nextInSeq) openGap(seqNum);
        else if (seqNum === s.nextInSeq) s.nextInSeq = seqNum + 1;
        break;
      }

      // --- Active, or waiting for the answer to our Logout -----------------

      if (msgType === MsgType.SequenceReset) {
        const newSeqNo = safeInt(message, Tag.NewSeqNo);
        const gapFill = message.get(Tag.GapFillFlag) === 'Y';
        if (newSeqNo === undefined) {
          send(MsgType.Reject, [
            [Tag.RefSeqNum, String(seqNum)],
            [Tag.Text, 'Required tag missing'],
            [Tag.RefTagID, String(Tag.NewSeqNo)],
            [Tag.RefMsgType, MsgType.SequenceReset],
            [Tag.SessionRejectReason, '1'],
          ]);
          if (seqNum === s.nextInSeq) s.nextInSeq = seqNum + 1;
          break;
        }
        const rejectLowering = (): void => {
          send(MsgType.Reject, [
            [Tag.RefSeqNum, String(seqNum)],
            [Tag.Text, `SequenceReset may not lower the sequence number: expecting ${s.nextInSeq}, NewSeqNo is ${newSeqNo}`],
            [Tag.RefTagID, String(Tag.NewSeqNo)],
            [Tag.RefMsgType, MsgType.SequenceReset],
            [Tag.SessionRejectReason, '5'],
          ]);
        };
        if (!gapFill) {
          // Reset mode: MsgSeqNum of this message is ignored.
          if (newSeqNo > s.nextInSeq) {
            skipTo(newSeqNo);
          } else if (newSeqNo < s.nextInSeq) {
            rejectLowering();
          }
          break;
        }
        // Gap fill mode: this message has to be in sequence itself.
        if (seqNum > s.nextInSeq) {
          openGap(seqNum);
          break;
        }
        if (seqNum < s.nextInSeq) {
          if (!possDup) {
            send(MsgType.Logout, []);
            disconnect('sequence-too-low', `Received MsgSeqNum ${seqNum}; expected ${s.nextInSeq}`);
          }
          break;
        }
        if (newSeqNo <= seqNum) {
          s.nextInSeq = seqNum + 1;
          rejectLowering();
          closeGapIfFilled();
        } else {
          skipTo(newSeqNo);
        }
        break;
      }

      if (seqNum > s.nextInSeq) {
        if (msgType === MsgType.Logout) {
          handleLogout(message);
          break;
        }
        // A ResendRequest is answered even when it arrives ahead of sequence.
        if (msgType === MsgType.ResendRequest) answerResendRequest(message);
        // So is a TestRequest: administrative messages are not sent again, so
        // waiting for the gap to be filled would leave it unanswered for good.
        if (msgType === MsgType.TestRequest) {
          const id = message.get(Tag.TestReqID);
          send(MsgType.Heartbeat, id === undefined ? [] : [[Tag.TestReqID, id]]);
        }
        openGap(seqNum, msgType);
        break;
      }

      if (seqNum < s.nextInSeq) {
        if (possDup) {
          actions.push({ type: 'warning', text: `Duplicate of message ${seqNum} ignored` });
          break;
        }
        send(MsgType.Logout, []);
        disconnect('sequence-too-low', `Received MsgSeqNum ${seqNum}; expected ${s.nextInSeq}`);
        break;
      }

      // In sequence.
      s.nextInSeq = seqNum + 1;
      closeGapIfFilled();

      switch (msgType) {
        case MsgType.Heartbeat:
          break;
        case MsgType.TestRequest: {
          const id = message.get(Tag.TestReqID);
          send(MsgType.Heartbeat, id === undefined ? [] : [[Tag.TestReqID, id]]);
          break;
        }
        case MsgType.ResendRequest:
          answerResendRequest(message);
          break;
        case MsgType.Reject: {
          const action: Extract<SessionAction, { type: 'session-reject' }> = { type: 'session-reject' };
          const refSeqNum = safeInt(message, Tag.RefSeqNum);
          const refTagId = safeInt(message, Tag.RefTagID);
          const refMsgType = message.get(Tag.RefMsgType);
          const reason = message.get(Tag.SessionRejectReason);
          const text = message.get(Tag.Text);
          if (refSeqNum !== undefined) action.refSeqNum = refSeqNum;
          if (refTagId !== undefined) action.refTagId = refTagId;
          if (refMsgType !== undefined) action.refMsgType = refMsgType;
          if (reason !== undefined) action.reason = reason;
          if (text !== undefined) action.text = text;
          actions.push(action);
          break;
        }
        case MsgType.Logout:
          handleLogout(message);
          break;
        case MsgType.Logon:
          actions.push({ type: 'warning', text: 'A second Logon arrived on an active session and was ignored' });
          break;
        default:
          actions.push({ type: 'deliver', message, possDup });
      }
      break;
    }
  }

  return { state: s, actions };
}

/** The four ids that go into every standard header. */
export interface SessionIds {
  readonly senderCompId: string;
  readonly targetCompId: string;
  readonly senderSubId: string;
  readonly targetSubId: string;
}

/**
 * Builds the full field list of an outbound message: the standard header in
 * the order of the Standard Header table of the Rules of Engagement (35, 49,
 * 56, 57, 50, 34, 52), then the body. Pass the result to `encodeMessage`.
 *
 * The documentation's own examples do not keep to one order (they show at
 * least five), so the server evidently does not insist on one. The table
 * order is also the one its C# walkthrough writes.
 */
export function buildOutboundFields(ids: SessionIds, out: OutboundMessage, now: number): FixField[] {
  const sendingTime = formatUtcTimestamp(now);
  const fields: FixField[] = [
    [Tag.MsgType, out.msgType],
    [Tag.SenderCompID, ids.senderCompId],
    [Tag.TargetCompID, ids.targetCompId],
    [Tag.TargetSubID, ids.targetSubId],
    [Tag.SenderSubID, ids.senderSubId],
    [Tag.MsgSeqNum, String(out.seqNum)],
    [Tag.SendingTime, sendingTime],
  ];
  if (out.possDup === true) {
    fields.push([Tag.PossDupFlag, 'Y'], [Tag.OrigSendingTime, sendingTime]);
  }
  fields.push(...out.body);
  return fields;
}
