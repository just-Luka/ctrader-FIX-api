# Protocol notes

What this package knows about the cTrader FIX API, where each fact comes from, where the
sources disagree, and what was chosen where they say nothing. Sources were read on
2026-12-13. Nothing here was checked against a real cTrader server; see "Not verified" at the
end.

## Sources

Official (Spotware's cTrader help centre):

| Short name | Address |
|---|---|
| RoE | https://help.ctrader.com/fix/specification/ ("cTrader FIX engine (Rules of Engagement)") |
| Dictionary | https://help.ctrader.com/fix/FIX44-CSERVER.xml (the published FIX dictionary) |
| Model | https://help.ctrader.com/fix/communication-model/ |
| Credentials | https://help.ctrader.com/fix/getting-credentials/ |
| Window picture | https://help.ctrader.com/fix/img/getting-fix-api-0.png (the picture of the FIX API window on the Credentials page) |
| FAQ | https://help.ctrader.com/fix/faqs/ |
| Limits | https://help.ctrader.com/fix/limitations/ |
| Walkthrough | https://help.ctrader.com/fix/sending-and-receiving-messages/ |

Secondary (Spotware's own, but not the specification):

| Short name | Address | Licence | Use made of it |
|---|---|---|---|
| Forum | https://community.ctrader.com/forum/fix-api/10368 (Spotware post of 14 Oct 2016) | - | port numbers, as a second witness |
| Python package | https://github.com/spotware/cTraderFixPy | MIT | read for facts; no code copied |
| C# sample | https://github.com/spotware/FIX-API-Sample | none stated | read for facts; no code copied |
| QuickFIX/n samples | https://github.com/spotware/quickfixnsamples.net | MIT | read for facts; no code copied |

The base protocol is FIX 4.4 (RoE, "FIX version"): https://www.fixtrading.org/standards/fix-4-4/

Rule followed throughout: where two sources disagree, the official documentation wins, and
within it the field tables win over the examples.

## Two connections

- There are two kinds of connection, a price connection and a trade connection, "and each type
  has its own separate set of credentials. Trading operations requests cannot be sent through
  the price connection's credentials and vice versa." (Credentials)
- They are told apart by `TargetSubID` (57): `QUOTE` or `TRADE`. (RoE, "Standard header")
- With several connections open at once, "the server will send a copy of the FIX response to
  each active connection." (FAQ)
- The FIX API gives prices and trading only: no balance, margin, leverage or history.
  (Limits)

## Hosts and ports

- The Rules of Engagement give **no host and no port**. The host is per broker and per
  environment and is shown, with the ports, in the FIX API window of the cTrader application.
  (Credentials)
- The port numbers are in the official documentation all the same, in the Window picture:
  "Port: 5211 (SSL), 5201 (Plain text)" under Price Connection and "Port: 5212 (SSL), 5202
  (Plain text)" under Trade Connection.
- The Forum post says the same: "For Price Connection Port: 5211 for SSL, 5201 remains for
  plain text" and "For Trade Connection Port: 5212 for SSL, 5202 remains for plain text".

| Connection | Plain TCP | TLS |
|---|---|---|
| Price (`QUOTE`) | 5201 | 5211 |
| Trade (`TRADE`) | 5202 | 5212 |

- The C# sample connects to 5211 and 5212 with TLS; the Python package's configuration example
  uses 5201 without TLS. Both agree with the picture and the forum post.
- This package defaults to TLS and the TLS ports, because the password travels in the Logon
  message. `port` and `tls` override both. The window in the application is the authority.

## Identity fields

From the RoE "Standard header" table, in the table's order:

| Tag | Field | Required | Value |
|---|---|---|---|
| 8 | BeginString | yes | `FIX.4.4`, first field |
| 9 | BodyLength | yes | second field |
| 35 | MsgType | yes | third field |
| 49 | SenderCompID | yes | `<Environment>.<BrokerUID>.<Trader Login>`: "Environment is a determination of the server, like demo or live; BrokerUID is provided by cTrader and Trader Login is a numeric identifier of the trader account" |
| 56 | TargetCompID | yes | "The valid value is `CSERVER`" |
| 57 | TargetSubID | yes | `QUOTE` or `TRADE` |
| 50 | SenderSubID | no | any; "Must be set to `QUOTE` if `TargetSubID=QUOTE`" |
| 34 | MsgSeqNum | yes | |
| 52 | SendingTime | yes | UTC, example `20131129-15:40:08.155` |
| 10 | CheckSum | yes | three digits, last field |

- Demo and live differ in the first part of SenderCompID (`demo.` or `live.`) and in the host.
  This package treats only a first part of exactly `demo` (any letter case) as demo; anything
  else, including an id with no environment at all, needs `allowLive: true`.
- `Username` (553) "must contain a numeric trader login value". This package defaults it to
  the last dot-separated part of SenderCompID.
- "Tags are in the wrong order" is listed as a reason for the server not answering at all
  (FAQ), so this package writes tags in the order of the documented tables, the header
  included: 35, 49, 56, 57, 50, 34, 52.
- The Window picture shows, for the price connection, "TargetCompID: cServer" and
  "SenderSubID: QUOTE", and for the trade connection "TargetCompID: cServer" and
  "SenderSubID: TRADE". Its SenderCompID has two parts (a broker name and a number, with no
  environment in front). See "Where the sources disagree" for both points.

## Session messages

All from RoE, "Session messages".

| Message | 35 | Direction | Fields (R = required) |
|---|---|---|---|
| Heartbeat | `0` | both | 112 TestReqID (required when answering a Test Request) |
| Test Request | `1` | both | 112 TestReqID (R), "should be incremental" |
| Resend Request | `2` | both | 7 BeginSeqNo (R), 16 EndSeqNo (R) |
| Reject | `3` | both | 45 RefSeqNum (R), 58 Text, 354/355 EncodedTextLen/EncodedText, 371 RefTagID, 372 RefMsgType, 373 SessionRejectReason |
| Sequence Reset | `4` | both | 123 GapFillFlag, 36 NewSeqNo (R); "can only increase a sequence number" |
| Logout | `5` | both | 58 Text ("Logon rejection details. Used only for cTrader-to-client messages as an invalid Logon message response.") |
| Logon | `A` | client first, server answers | 98 EncryptMethod (R, `0`), 108 HeartBtInt (R, default 30, `0` = no heartbeats), 141 ResetSeqNumFlag (`Y`), 553 Username, 554 Password |

- "All sides of a FIX session should have sequence numbers reset on establishing a FIX
  session." (RoE, "Sequence number reset"). This package always sends `141=Y` and starts both
  counters at 1 on every logon.
- "If an invalid Logon message is received by cTrader (with invalid fields), cTrader sends a
  Logout message in response." The documented example carries
  `58=InternalError: RET_INVALID_DATA`. This package reports that as `FixLogonError` with the
  text unchanged.
- SessionRejectReason (373) values listed: `0` invalid tag number, `1` missing required tag,
  `2` tag not defined for this message type, `3` undefined tag, `4` no value for tag, `5` value
  out of range, `6` incorrect data format, `7` decryption problem, `8` signature error,
  `9` CompID problem, and further standard FIX values.
- "When quotes are streaming, it negates the need for the heartbeat to be sent." (FAQ) So the
  price connection may send no heartbeats while prices flow.
- "If your message is not a valid FIX message, the server will not respond to it." (FAQ)
- Reject: "Refused messages must be recorded and an increment must be applied to the incoming
  sequence number." So a message that is refused still counts.
- GapFillFlag (123) is described in the RoE as "Yes or No" with type String; the Dictionary
  types it BOOLEAN, whose values are `Y` and `N`. This package sends `Y` and reads only `Y` as
  a gap fill.

## Application messages

Client to server unless marked. R = required. Tags are listed in the order of the RoE tables,
which is the order this package writes them in.

### Market Data Request (35=V), price connection

| Tag | Field | | Values |
|---|---|---|---|
| 262 | MDReqID | R | new id to subscribe; the same id again to unsubscribe |
| 263 | SubscriptionRequestType | R | `1` subscribe, `2` unsubscribe |
| 264 | MarketDepth | R | `0` depth (full book), `1` spot |
| 265 | MDUpdateType | R | "Only the Incremental Refresh is supported" (this package sends `1`, as the examples do). The Dictionary marks it as not required; the RoE table is followed |
| 267 | NoMDEntryTypes | R | "Always set to `2`" |
| 269 | MDEntryType | R | `0` bid, `1` offer (both, as a repeating group) |
| 146 | NoRelatedSym | R | number of symbols |
| 55 | Symbol | R | FIX symbol id (a number) |

### Market Data Snapshot/Full Refresh (35=W), server to client

262 MDReqID (R in the table), 55 Symbol (R), 268 NoMDEntries (R), then per entry: 269
MDEntryType (`0` bid, `1` offer), 299 QuoteEntryID, 270 MDEntryPx, 271 MDEntrySize, 278
MDEntryID. A spot subscription is answered with W messages of up to two entries carrying 269
and 270 only. A depth subscription starts with one W carrying every level with 271 and 278.

### Market Data Incremental Refresh (35=X), server to client

262 MDReqID (R in the table), 268 NoMDEntries (R), then per entry: 279 MDUpdateAction (R; `0`
new, `2` delete), 269 MDEntryType, 278 MDEntryID (R), 55 Symbol (R), 270 MDEntryPx and 271
MDEntrySize (only with `279=0`). Depth subscriptions only.

### Market Data Request Reject (35=Y), server to client

262 MDReqID (R), 281 MDReqRejReason (`0` unknown symbol, `4` unsupported
SubscriptionRequestType, `5` unsupported MarketDepth), and in the examples 58 Text.

### Security List Request (35=x) and Security List (35=y)

Request: 320 SecurityReqID (R), 559 SecurityListRequestType (R; only `0`), 55 Symbol
(optional: "An ID for resolving the symbol name").

Answer: 320 SecurityReqID (R), 322 SecurityResponseID (R), 560 SecurityRequestResult (R; `0`
valid, `1` invalid or unsupported, `2` no instruments match, `3` not authorised, `4`
temporarily unavailable, `5` not supported), 146 NoRelatedSym, then per symbol 55 Symbol,
1007 SymbolName, 1008 SymbolDigits ("Possible values from `0` to `5`").

### New Order Single (35=D), trade connection

| Tag | Field | | Values |
|---|---|---|---|
| 11 | ClOrdID | R | "A unique identifier of the order allocated by the client" |
| 55 | Symbol | R | FIX symbol id |
| 54 | Side | R | `1` buy, `2` sell |
| 60 | TransactTime | R | time of the request, UTC |
| 38 | OrderQty | R | "A maximum precision is 0.01" |
| 40 | OrdType | R | `1` market (handled as IOC), `2` limit (GTC), `3` stop (GTC) |
| 44 | Price | | required for limit |
| 99 | StopPx | | required for stop |
| 59 | TimeInForce | | "Deprecated, this value will be ignored"; listed values `1` GTC, `3` IOC, `6` GTD |
| 126 | ExpireTime | | `YYYYMMDD-HH:MM:SS`; makes a limit or stop order Good Till Date |
| 721 | PosMaintRptID | | position to add the order to; "only for hedged accounts" |
| 494 | Designation | | "A custom order label" |

This package never sends tag 59. It writes ExpireTime with whole seconds, as documented.
There are no stop-loss or take-profit fields on the request; tags 1000 to 1006 appear only
in reports.

### Order Status Request (35=H)

11 ClOrdID (R), 54 Side. "For a correct interaction, it is very important to have unique
client order identifiers (ClOrdID) for all orders."

### Order Mass Status Request (35=AF)

584 MassStatusReqID (R), 585 MassStatusReqType (R; only `7`, all orders), 225 IssueDate
("If set, the response will contain only orders created before this date."). "The answer will be returned as a number of
Execution Report messages (one for each order), or as a Business Message Reject message if
no orders are found."

IssueDate is a point where the sources differ. The RoE table types it String, and the RoE
example sends it as a timestamp
(`225=20170404-07:20:44.582`) and this package writes it that way, with milliseconds. The
Dictionary types the field LOCALMKTDATE, which in FIX is a date without a time
(`YYYYMMDD`). Which of the two the server reads has not been tried.

### Execution Report (35=8), server to client

37 OrderID (R), 11 ClOrdID, 911 TotNumReports, 150 ExecType (R), 39 OrdStatus (R), 55
Symbol, 54 Side, 60 TransactTime, 6 AvgPx, 38 OrderQty, 151 LeavesQty, 14 CumQty, 32
LastQty, 40 OrdType, 44 Price, 99 StopPx, 59 TimeInForce, 126 ExpireTime, 58 Text, 103
OrdRejReason (`0` only), 721 PosMaintRptID, 494 Designation, 584 MassStatusReqID, and the
custom tags 1000 AbsoluteTP, 1001 RelativeTP, 1002 AbsoluteSL, 1003 RelativeSL, 1004
TrailingSL (`Y`/`N`), 1005 TriggerMethodSL (`1` to `4`), 1006 GuaranteedSL (`Y`/`N`).

| ExecType (150) | Meaning | | OrdStatus (39) | Meaning |
|---|---|---|---|---|
| `0` | New | | `0` | New |
| `4` | Canceled | | `1` | Partially filled |
| `5` | Replace | | `2` | Filled |
| `8` | Rejected | | `4` | Cancelled |
| `C` | Expired | | `8` | Rejected |
| `F` | Trade | | `C` | Expired |
| `I` | Order Status | | | |

The dictionary adds OrigClOrdID (41) and LastPx (31) to this message and `5` (Replaced) to
OrdStatus. This package reads all three when present and relies on none of them.

### Order Cancel Request (35=F) and Order Cancel/Replace Request (35=G)

Cancel: 41 OrigClOrdID (R), 37 OrderID, 11 ClOrdID (R, the id of the cancel request).

Replace: 41 OrigClOrdID (R), 37 OrderID ("A preferable method to use"), 11 ClOrdID (R), 38
OrderQty (R), 44 Price (limit orders), 99 StopPx (stop orders), 126 ExpireTime (pending
orders).

Both are answered with an Execution Report (`150=4` or `150=5`) on success. The documented
failures are Business Message Rejects with texts beginning `ORDER_NOT_FOUND:`.

### Order Cancel Reject (35=9), server to client

37 OrderID (R), 11 ClOrdID (R), 41 OrigClOrdID, 39 OrdStatus (R), 434 CxlRejResponseTo (R;
`1` cancel, `2` amend), 58 Text.

### Request for Positions (35=AN) and Position Report (35=AP)

Request: 710 PosReqID (R), 721 PosMaintRptID (one position; all open positions without it).

Report, one message per position: 710 PosReqID (R), 721 PosMaintRptID, 727
TotalNumPosReports (R; `0` when there are none), 728 PosReqResult (R; `0` valid, `2` no
open positions match), 55 Symbol, 702 NoPositions (`1`), 704 LongQty, 705 ShortQty, 730
SettlPrice (average price), 1000 AbsoluteTP, 1002 AbsoluteSL, 1004 TrailingSL, 1005
TriggerMethodSL, 1006 GuaranteedSL.

### Business Message Reject (35=j), server to client

45 RefSeqNum, 372 RefMsgType, 379 BusinessRejectRefID, 380 BusinessRejectReason (R; `0`
only), 58 Text. "Sent when the system is unable to process a subscription request or an
order cannot be executed."

## The documented examples do not verify as printed

The message reference prints 45 example messages (42 in RoE, 1 in Model, 2 in Walkthrough).
They are the test fixtures in `test/fixtures/doc-examples.ts`, each with its page address.

- **None of the 45 has a correct BodyLength and CheckSum as printed.**
- 28 of them verify byte for byte once `live.` is removed from the CompID. They look like real
  captures taken with a two-part CompID and edited afterwards.
- The 2 examples of the Walkthrough verify once the space is removed from their SendingTime,
  which that page prints as `52=20170117- 08:03:04`. They carry the two-part CompID as they
  stand.
- The encoder of this package reproduces those 30 exactly from their fields.
- The other 15 do not verify either way (other fields were edited too).

So the examples are evidence for field order and content, not for framing arithmetic. The
arithmetic in this package follows FIX 4.4 and is checked against values worked out outside
the package.

## Where the sources disagree

| Point | One source | Another | Followed |
|---|---|---|---|
| TargetCompID | RoE: "The valid value is `CSERVER`". Model: "It is the only valid value within cTrader FIX API". Every example message, the 30 that verify included, carries `CSERVER`, as `56` from the client and as `49` from the server | Window picture: "TargetCompID: cServer" for both connections. Walkthrough: "it is provided in the FIX API form of cTrader (usually it is cServer)" and "it will always be cServer", though the comment in its own code says 'Valid value is "CSERVER"'. Python package and QuickFIX/n samples use `cServer` | The default is `CSERVER`, because the specification and the captured messages say so. It is overridable with `targetCompId`, and the README tells the reader to pass what the window shows. Incoming CompIDs are compared without regard to letter case. Whether the server does the same is not known |
| SenderCompID | RoE: three parts, `live.theBroker.12345` | Model example: `49=theBroker.12345`; the examples' checksums match the two-part form; the Window picture shows a two-part value too | whatever the application shows is sent unchanged; only a leading `demo.` counts as demo, so a two-part id needs `allowLive: true` and has its last part as the default Username |
| Field order of Market Data Request | RoE table: ... 265, 267, 269, 146, 55 | RoE examples: ... 265, 146, 55, 267, 269 | the table (which is also the FIX 4.4 order) |
| MDReqID in W and X | RoE tables: required | RoE examples: absent | not relied on; messages are routed by Symbol (55) |
| Answer to Order Status Request | RoE ExecType list has `I` = Order Status | RoE example answer shows `150=0` | any Execution Report for that ClOrdID answers the request, except a resent one that is not `150=I` |
| OrdStatus values | RoE: `0 1 2 4 8 C` | Dictionary adds `5` | all accepted |
| Fields of Execution Report | RoE table has neither 41 nor 31 | Dictionary has OrigClOrdID and LastPx; RoE cancel example carries 41 | read when present |
| MDUpdateAction | RoE: `0`, `2` | Dictionary adds `1` (change) | `1` is handled as a replacement of that entry |
| Security List example | announces `146=143` | prints 55 symbols | the decoder's group reader reports the mismatch; the fixture test records it |
| Plain or TLS | Window picture and Forum: both exist | QuickFIX/n sample notes say plain text only for that sample | TLS by default, plain on request |
| IssueDate (225) | RoE example: a timestamp | Dictionary: LOCALMKTDATE, a date | the example's form |
| GapFillFlag (123) | RoE: "Yes or No", String | Dictionary: BOOLEAN | `Y` |
| MDUpdateType (265) | RoE table: required | Dictionary: not required | always sent |
| Header order | RoE table: 35, 49, 56, 57, 50, 34, 52; the code on the Walkthrough page writes that order | The request examples show six other orders and never the table's (see below) | the table |

## What the documentation leaves unsaid, and what this package does

Session layer:

- **Header order.** This package writes the order of the header table: 35, 49, 56, 57, 50,
  34, 52. The examples are no guide. Of the 18 messages a client sends (16 in the RoE, 1 in the
  Model, 1 in the Walkthrough), none uses the table's order, and between them they show six:

  | Order of the header tags | Examples | Of which verify |
  |---|---|---|
  | 35, 49, 56, 34, 52, 57, 50 | 4 (3 in the RoE, 1 in the Walkthrough) | 4 |
  | 35, 49, 56, 34, 52, 50, 57 | 5 | 5 |
  | 35, 49, 56, 34, 52, 50 (no 57) | 2 | 2 |
  | 35, 34, 49, 50, 52, 56, 57 | 5 | 1 |
  | 35, 34, 49, 52, 56, 57 (no 50) | 1 | 1 |
  | 35, 34, 49, 57, 50, 52, 56 | 1 (Model) | 0 |

  The ones that verify are byte-exact messages, so a server has at some time been sent five
  different orders. That suggests the order of these seven tags does not matter to it, as in
  FIX 4.4, where only 8, 9 and 35 have a fixed place. The table's order is the documented
  one, and it is the order the code on the Walkthrough page writes. It has not been tried
  against a server by this package.
- **SendingTime precision.** The header table shows milliseconds. Of the 16 request examples
  in the RoE, 6 carry milliseconds and 10 whole seconds. This package sends milliseconds;
  ExpireTime is sent with whole seconds as its row says.
- **SenderSubID.** Optional in the table, but "must be set to QUOTE" on the price connection.
  The Window picture shows `SenderSubID: QUOTE` for the price connection and `SenderSubID:
  TRADE` for the trade connection, and those are the defaults here.
- **Logout from the client.** It carries no Text (58): the RoE has that field "only for
  cTrader-to-client messages". When this package ends a session itself, the reason goes to
  `onClose` and not onto the wire.
- **A message that is framed correctly but cannot be read** (an invalid tag, a data field cut
  short). It used up a sequence number, and the RoE says a refused message is counted. This
  package answers with a Reject (35=3) carrying RefSeqNum (45), RefMsgType (372) and
  SessionRejectReason (373: `0` for an invalid tag, `6` for a bad data field) as far as they
  can be read from the bytes, advances the expected number, and reports the error through
  `onError`. When not even MsgSeqNum can be read, it is treated like a garbled frame. A field
  with an empty value (`58=`) is not treated as an error at all: FIX forbids it, a server may
  send it, and it is read as an empty string. The encoder still refuses to write one.
- **A gap in what the server sent.** One Resend Request with `7=<expected>` and `16=0`
  ("everything after"). Messages that arrive ahead of sequence are dropped while waiting, in
  the expectation that the resend brings them again, and the connection is dropped
  (`resend-timeout`) when the gap is not filled in time. A Test Request that arrives ahead of
  sequence is answered at once, since administrative messages are not sent a second time. It
  is not known whether the real server honours a Resend Request, given that sequence numbers
  are reset on every logon.
- **Messages the resend does not bring.** When the server answers with a Sequence Reset that
  moves past sequence numbers, or the session ends with the gap open, `onError` receives a
  `FixInboundGapError` with the range and with the messages of that range that had arrived
  and been dropped (number and MsgType, at most 100 listed). Nothing is delivered late.
- **A sequence number lower than expected.** With PossDupFlag (43=Y) the message is ignored.
  Without it the session is ended with a Logout (`sequence-too-low`), as FIX 4.4 prescribes.
- **A Resend Request from the server.** This package **never sends an application message a
  second time**. It answers with one Sequence Reset in gap-fill mode over the range that was
  asked for: from BeginSeqNo (7) to EndSeqNo (16), or to the last message sent when EndSeqNo
  is `0`, missing, or beyond it. NewSeqNo (36) is the number after that range. Any order,
  cancel or replace in the range that is still waiting is settled with
  `FixOutcomeUnknownError` (cause `not-resent`); one outside the range is left alone. An
  EndSeqNo below BeginSeqNo is answered with a Reject. A request that begins after the last
  message sent is not answered and is reported through `onError`: the two sides then disagree
  about what was sent.
- **Sequence Reset.** Gap fill (123=Y) must be in sequence itself; reset mode ignores its own
  number. Neither may lower the expected number.
- **Liveness.** Any received bytes count, not only heartbeats (see FAQ). After the heartbeat
  interval plus 20% of silence a Test Request is sent; after the same time again without
  traffic the connection is dropped (`heartbeat-timeout`). TestReqID is a counter, as the
  table asks ("should be incremental").
- **HeartBtInt.** The value in the server's Logon answer is adopted if it differs from the
  one requested.
- **CompID check.** A message whose SenderCompID is not the configured TargetCompID (letter
  case ignored) ends the session. SendingTime accuracy is not checked.
- **Garbled frames.** A frame with a wrong CheckSum or BodyLength is reported through
  `onError`, not answered, and does not advance the expected sequence number, so the next good
  message shows a gap and is recovered by a resend.
- **Reconnecting.** Off by default on the trade connection, on by default on the price
  connection. A reconnect is a fresh logon with sequence numbers from 1. Subscriptions are
  renewed with new MDReqIDs. No trading request is ever repeated.

Requests and answers:

- **Unsubscribe.** No answer is documented, so `unsubscribe` settles once the request is
  written.
- **Subscribe.** Settles on the first data for the symbol or on a Market Data Request Reject.
  One request is sent per symbol, so that one bad symbol cannot fail the others in doubt. On
  timeout an unsubscribe is sent.
- **Spot and depth on the same symbol.** W messages carry no reliable MDReqID. When both
  kinds are subscribed for one symbol, a W whose entries carry MDEntryID (278) is taken as
  depth, one without as spot.
- **Security List.** Assumed to arrive as a single message and to be available on both
  connections (the Python package treats it as common to both).
- **Mass status and positions.** Reports are collected until TotNumReports (911), or
  TotalNumPosReports (727), is reached. When fewer arrive before the request timeout, the
  request fails with `FixTimeoutError` and the reports that did arrive are on its `partial`:
  a short list is not returned as if it were whole. When no report carried a total, what has
  arrived is returned when the timeout passes. The "no orders" Business Message Reject is
  surfaced as `FixBusinessRejectError`.
- **How a bad order is refused.** The documentation shows both a Business Message Reject and
  `150=8`. Both are handled; which one the server uses for which mistake is not documented.
- **Which request a reject belongs to.** A Business Message Reject is matched by
  BusinessRejectRefID (379) when it carries one, and by RefSeqNum (45) only when it does not.
  When it carries RefMsgType (372), the request must be of that type. A reject that names
  something this client is not waiting for goes to `onError` and settles nothing. A session
  Reject is matched by RefSeqNum (45), with the same check of 372.
- **A rejection without OrderID.** The table marks OrderID (37) as required on every
  Execution Report. A report with `150=8` is read without it all the same, so that a refusal
  is never dropped for a missing field; any other report without 37 is an error.
- **Order answered.** An order method settles only on the report that answers it: a new order
  on `150=0` or `150=F`, a cancel on `150=4`, a replace on `150=5`; `150=8` rejects any of
  them. For a market order the first report is expected to be `150=0`, with the fill
  following as a separate report. When the first report for a new order is `150=4` or `150=C`
  the method rejects with `FixOrderEndedError`. A report with any other ExecType for that
  ClOrdID, documented or not, settles nothing and only reaches `onExecution`; the method then
  ends with `FixOutcomeUnknownError` if nothing else arrives. It is assumed, from the cancel
  and replace examples, that the server puts the ClOrdID of the cancel or replace request in
  tag 11 of its answer.
- **Order quantity.** "A maximum precision is 0.01" is all the RoE says. This package refuses
  a quantity that is not above zero or is finer than 0.01 before sending it. Limits per
  symbol (minimum, step) are not documented and not checked.
- **Characters.** The RoE does not name a character set. This package writes and reads
  ISO 8859-1, one byte per character, and refuses, before sending, any value with a character
  above U+00FF, with the delimiter U+0001, or with no characters at all.
- **ClOrdID format and length limits.** Not documented. The default generator makes 12
  characters of letters and digits.
- **Partial fills, order of reports, behaviour around market close, netted accounts.** Not
  documented and not modelled.

## The simulator is a model, not a copy

`ctrader-fix-api/sim` answers in the shape of the documented examples, with its own handling
code. Its texts for cases the documentation does not show (`INVALID_REQUEST: ...`,
`POSITION_NOT_FOUND:...`) are invented. Its position model (one position per order unless
PosMaintRptID is given, full fills only, averages rounded to the symbol's digits) is a
simplification. Passing against the simulator shows that the client agrees with this reading
of the documentation, not that the reading is right.

## Not verified

- No message of this package has been sent to a real cTrader server.
- Host names, ports and TLS behaviour of real servers.
- Whether the real server accepts the header order of the table, which no example message
  uses, millisecond SendingTime and the default SenderSubID used here.
- **Which spelling of TargetCompID the real server wants**, `CSERVER` as in the specification
  or `cServer` as in the picture of the FIX API window, and whether it minds the letter case.
- **What a reject from `orderStatus()` means.** It is not known whether the server still
  finds an order that was filled, cancelled or expired, so a reject does not show that an
  order was never executed. The README says to compare `positions()` as well.
- Whether IssueDate (225) is read as a timestamp, as sent here, or as a date.
- Whether the real server sends or honours Resend Request and Sequence Reset, and how it
  takes a Reject (35=3) from a client.
- Whether the server ever sends a field with an empty value, an Execution Report with
  `150=8` and no OrderID, or `150=4` or `150=C` as the first answer to a new order. The
  client is prepared for each; none is documented.
- Every row of "What the documentation leaves unsaid".

`examples/demo-account.mjs` is the script for finding out, against a demo account.
