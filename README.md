<p align="center">
  <img src="https://raw.githubusercontent.com/just-Luka/ctrader-FIX-api/main/.github/banner.svg" alt="ctrader-fix-api: a typed TypeScript client for the cTrader FIX API, with a built-in simulator" width="100%">
</p>

# ctrader-fix-api

A typed TypeScript client for the [cTrader FIX API](https://help.ctrader.com/fix/), for Node.
Log on, list symbols, stream prices and depth, place, amend and cancel orders, and read
positions, over cTrader's two FIX 4.4 connections.

- **No runtime dependencies.** It has its own small FIX 4.4 codec and session layer on top of
  `node:net` and `node:tls`.
- **Typed.** Requests are methods with typed parameters; execution reports are a documented
  union told apart by `execType`; rejects are typed errors that keep the server's own text.
- **Honest about orders.** When the answer to an order never arrives, the promise rejects with
  an error that says the outcome is unknown. It never says "failed", and nothing is ever sent
  a second time on its own.
- **Demo by default.** A SenderCompID that does not start with `demo.` needs an explicit
  `allowLive: true`.
- **A simulator included.** `ctrader-fix-api/sim` is a small cTrader-like FIX server for localhost,
  with switches for dropped connections, silence, sequence gaps and damaged frames, so that
  your own code can be tested without an account.

This is an unofficial community package. It is not made or endorsed by Spotware Systems Ltd.
Trading carries risk; test on a demo account first.

## What it is not

It is **not a general FIX engine**. It speaks one dialect, the one in Spotware's
[Rules of Engagement](https://help.ctrader.com/fix/specification/), and only as an initiator.
It has no data dictionary loader, no message store and no acceptor for production use. If you
need FIX for another venue, use a full engine such as
[`jspurefix`](https://www.npmjs.com/package/jspurefix).

The FIX API itself gives prices and trading only. Balance, margin, history and bars are not
part of it; Spotware's Open API covers those (see
[`ctrader-one-api`](https://github.com/just-Luka/ctrader-one-api)).

## Status

Version 0.1.0. **Not published to npm**, and **not yet run against a real cTrader server**:
everything below is tested against the built-in simulator, which was written from the public
documentation. See [What is tested](#what-is-tested) and
[docs/protocol-notes.md](docs/protocol-notes.md), which lists every point where the
documentation is silent and what was chosen.

## Install

The package is not on npm. Until it is, build it from a clone and install the folder:

```sh
# inside a clone of this repository
npm install
npm run build

# then, in your own project
npm install /path/to/the/clone
```

Requires Node 22 or newer.

## Quick start

This runs as it stands: it starts the simulator on localhost and talks to it. It is
[`examples/sim-market-order.mjs`](examples/sim-market-order.mjs), shortened.

```ts
import { TradeClient } from 'ctrader-fix-api';
import { FixSimulator, DEFAULT_SIM_ACCOUNT } from 'ctrader-fix-api/sim';

const sim = await FixSimulator.start({ seed: 7 });

const trade = await TradeClient.connect({
  host: sim.host,
  port: sim.tradePort,
  tls: false, // the simulator speaks plain TCP on localhost
  senderCompId: DEFAULT_SIM_ACCOUNT.senderCompId,
  password: DEFAULT_SIM_ACCOUNT.password,
});

trade.onExecution(report => {
  console.log(report.execType, report.ordStatus, report.clOrdId, report.cumQty, report.avgPx);
});

const accepted = await trade.marketOrder({ symbolId: 1, side: 'BUY', quantity: '10000' });
console.log(await trade.positions());

await trade.close();
await sim.stop();
```

Output of the two bundled examples, copied from a run:

```
$ npm run build && node examples/sim-market-order.mjs
Logged on to the trade connection (demo)
execution report: NEW   status NEW  ClOrdID example-1  order 1001  filled 0 of 10000
execution report: TRADE status FILLED  ClOrdID example-1  order 1001  filled 10000 of 10000  at 1.08503
marketOrder() resolved with NEW; position 1001
position 1001: BUY 10000 of symbol 1 at 1.08503
Logged out

$ node examples/sim-quotes.mjs
Logged on to the price connection (demo)
Symbols: 1=EURUSD, 2=GBPUSD, 4=USDJPY, 41=XAUUSD
EURUSD  bid 1.085  ask 1.08503
EURUSD  bid 1.08497  ask 1.085
EURUSD  bid 1.08499  ask 1.08502
EURUSD  bid 1.08498  ask 1.08501
EURUSD  bid 1.08496  ask 1.08499
Depth, best first:
  ask 1.08499 x 1000000
  ask 1.085 x 2000000
  ask 1.08501 x 3000000
  bid 1.08496 x 1000000
  bid 1.08495 x 2000000
  bid 1.08494 x 3000000
Logged out
```

## Connecting to a real account

### Where the credentials are

In the cTrader application, select the **cog icon** (bottom left) and then **FIX API**. The
window shows two sets of credentials, one for the **price connection** and one for the **trade
connection**, each with a **Copy** button, and a **Change password** button for the FIX
password. Trading requests cannot be sent with the price connection's credentials, nor the
other way round.

Each set lists a host name, a port for TLS and one for plain text, a password, and the values
`SenderCompID`, `TargetCompID` and `SenderSubID`. **Pass them exactly as the window shows
them**, letter case included.

Symbols are numbers in FIX. The **FIX symbol ID** is at the bottom of each symbol's
information window, and it **differs between brokers**: look it up, or call `symbols()`, before
you trade.

```ts
import { QuoteClient, TradeClient } from 'ctrader-fix-api';

const common = {
  host: process.env.CTRADER_FIX_HOST!,
  senderCompId: process.env.CTRADER_FIX_SENDER_COMP_ID!, // demo.<broker id>.<account number>
  password: process.env.CTRADER_FIX_PASSWORD!,
  // targetCompId: 'cServer', // if that is how your FIX API window writes it; see below
};

const quotes = await QuoteClient.connect(common); // TLS, port 5211
const trade = await TradeClient.connect(common); // TLS, port 5212
```

Ports default to 5211 (price) and 5212 (trade) with TLS, and to 5201 and 5202 with
`tls: false`. Those are the numbers in the picture of the FIX API window in Spotware's
documentation ("5211 (SSL), 5201 (Plain text)" and "5212 (SSL), 5202 (Plain text)"); the Rules
of Engagement themselves name none. If your window shows other values, pass `port`.

**`targetCompId` is the one value to check by hand.** It defaults to `CSERVER`, which is what
the Rules of Engagement call "the valid value" and what every example message carries. The
picture of the FIX API window, and Spotware's walkthrough, write it `cServer`. Whether the
server minds the difference could not be tested here. If your window shows anything other than
`CSERVER`, pass that: `targetCompId: 'cServer'`. A server that does not accept a Logon may
close the connection or not answer at all, so a wrong value shows up as a `FixConnectionError`
or a `FixTimeoutError` from `connect()`, whose message lists what to check.

Values go on the wire as ISO 8859-1. A password, id or label may hold the characters U+0000 to
U+00FF except U+0001 (the field delimiter), and may not be empty. Anything else is refused
before a byte is sent, with a `CTraderFixError` that names the option and does not quote its
value: by `connect()` for the credentials, and by the order methods for `clOrdId`, `label` and
the other ids, as a rejected promise that uses up no sequence number.

[`examples/demo-account.mjs`](examples/demo-account.mjs) does this against a demo account,
reading the three values from the environment. It only reads unless you add `--trade` with a
symbol, a side and a quantity.

### Demo by default

The environment is the first part of the SenderCompID. Only `demo.` counts as demo. Anything
else is treated as live, where orders trade real money, and is refused unless you say so:

```ts
const trade = await TradeClient.connect({ ...common, allowLive: true });
```

### Why client order ids matter

Every order carries a `ClOrdID` that you, not the server, choose. It is the only handle you
have on an order whose answer you never saw. If the connection drops after the order was
written, the order may or may not have reached the server. With the id you can ask
(`orderStatus(clOrdId)`); without it you can only guess, and a guess that resends the order
can open the position twice.

So:

- Leave `clOrdId` out and the client makes one (a random prefix and a counter), which you get
  back on every report and on `FixOutcomeUnknownError.clOrdId`.
- Or supply your own, or a `generateId` function, when you want to store the id **before**
  the order is sent, so that it survives a crash of your own process.
- Never reuse one. The documentation asks for unique ids for all orders.

```ts
try {
  await trade.limitOrder({ symbolId: 1, side: 'BUY', quantity: '1000', price: '1.0800', clOrdId: 'my-order-0001' });
} catch (error) {
  if (error instanceof FixOutcomeUnknownError) {
    // Do not send it again. Find out first: ask for the order AND look at the positions.
    const state = await trade.orderStatus(error.clOrdId).catch(reason => reason);
    const positions = await trade.positions();
  }
}
```

A reject from `orderStatus()` is **not proof that the order was never executed**. It says that
the server finds no order under that id now. Whether it still finds an order that was filled
or cancelled at once is not documented, and has not been tried against a real server. So
compare `positions()` with what you had before, and treat the order as possibly executed until
both agree that it was not.

## API at a glance

Both clients are created with `connect(options)`, which resolves once logged on.

### Options

| Option | Default | Meaning |
|---|---|---|
| `host`, `senderCompId`, `password` | required | From the FIX API window |
| `port` | 5211 / 5212 (TLS), 5201 / 5202 (plain) | |
| `tls`, `tlsOptions` | `true` | TLS on; `tlsOptions` goes to `tls.connect` |
| `username` | last part of `senderCompId` | Tag 553, the account number |
| `senderSubId` | `QUOTE` or `TRADE` | Tag 50 |
| `targetCompId` | `CSERVER` | Tag 56. Pass it as the FIX API window writes it |
| `heartbeatIntervalSec` | 30 | Tag 108 |
| `allowLive` | `false` | Needed for any SenderCompID not starting with `demo.` |
| `requestTimeoutMs` | 15000 | Wait for the answer to a request |
| `connectTimeoutMs`, `logonTimeoutMs`, `logoutTimeoutMs` | 10000, 10000, 5000 | |
| `reconnect` | `true` for prices, `false` for trading | `true`, `false` or `{ initialDelayMs, maxDelayMs, factor, jitter, maxAttempts }` |
| `generateId` | random prefix and counter | Makes ClOrdID, MDReqID and the other request ids |
| `debug` | none | One line per message; the password is masked |

### Both clients

| Member | |
|---|---|
| `symbols()` | Security List: `{ id, name, digits }[]` |
| `symbol(id)` | One instrument, or `undefined` |
| `onClose(handler)` | A logged-on session ended; `info.reason`, `info.willReconnect` |
| `onReconnect(handler)` | Logged on again after a loss |
| `onError(handler)` | What belongs to no waiting request: damaged frames, messages that could not be read, messages from the server that were lost, rejects nobody waits for |
| `close()` / `logout()` | Logout, then close |
| `isOpen`, `environment`, `kind` | |

### `QuoteClient` (price connection)

| Method | |
|---|---|
| `subscribeSpots(ids, handler)` | Best bid and ask: `{ symbolId, bid, ask }` |
| `subscribeDepth(ids, handler)` | The book after each change: `{ symbolId, bids, asks, snapshot }`, best first |

Both resolve, once the first data has arrived, with a function that unsubscribes. After a
reconnect, subscriptions are renewed.

### `TradeClient` (trade connection)

| Method | Sends | Resolves with |
|---|---|---|
| `marketOrder({ symbolId, side, quantity })` | New Order Single, `40=1` | the `NEW` report, or the `TRADE` report if a fill is the first answer |
| `limitOrder({ ..., price, expireTime? })` | `40=2` | same |
| `stopOrder({ ..., stopPrice, expireTime? })` | `40=3` | same |
| `cancelOrder({ origClOrdId, orderId? })` | Order Cancel Request | the `CANCELED` report |
| `replaceOrder({ origClOrdId, orderId?, quantity, price?, stopPrice?, expireTime? })` | Order Cancel/Replace Request | the `REPLACED` report |
| `orderStatus(clOrdId)` | Order Status Request | the order's current report |
| `massStatus({ issuedBefore? })` | Order Mass Status Request | one report per order |
| `positions({ positionId? })` | Request for Positions | `Position[]`, empty when there are none |
| `onExecution(handler)` | | every Execution Report, including fills that come later |

Orders also take `clOrdId`, `positionId` (add to an existing position; hedged accounts only)
and `label`. Time in force is not a parameter: the server ignores tag 59 and derives it, IOC
for market orders, GTC for limit and stop orders, GTD when `expireTime` is given. Stop loss and
take profit cannot be set through the FIX API; reports only show them.

`quantity` must be above zero and no finer than 0.01, the precision the Rules of Engagement
give for OrderQty. Anything else is refused before it is sent.

**What settles an order method.** Only the report that answers the request:

- A new order resolves on `NEW` or `TRADE`. It rejects with `FixOrderRejectedError` on
  `REJECTED`, and with `FixOrderEndedError` when the first answer is `CANCELED` or `EXPIRED`:
  the server took the order and ended it, and nothing is working.
- `cancelOrder` resolves on `CANCELED` and on nothing else; `replaceOrder` on `REPLACED` and
  on nothing else. A fill that arrives while a cancel is waiting does not resolve the cancel.
- A report that names the request but says something else settles nothing. That includes an
  `UNKNOWN` report, one whose ExecType the documentation does not list: this package does not
  guess what it means. If nothing better follows, the method ends as every unanswered order
  does, with `FixOutcomeUnknownError`.
- Every report reaches `onExecution`, whether it settled something or not.

**Answers made of several messages.** `positions()` and `massStatus()` resolve when as many
reports have arrived as the server announced (tags 727 and 911). If fewer arrive in time they
reject with `FixTimeoutError`, and `error.partial` holds the ones that did: an incomplete list
is never handed over as the answer. Only when no report carried a total do they resolve, at
the end of the wait, with what arrived.

### Execution reports

`report.execType` is one of `NEW`, `TRADE`, `CANCELED`, `REPLACED`, `REJECTED`, `EXPIRED`,
`ORDER_STATUS` or `UNKNOWN` (anything the documentation does not list, with `rawExecType`).
`report.ordStatus` is `NEW`, `PARTIALLY_FILLED`, `FILLED`, `CANCELED`, `REPLACED`, `REJECTED`
or `EXPIRED`. Every report has `raw`, the whole message, for fields that are not mapped.

### Prices and quantities are strings

Prices and quantities are never passed through a binary float on the way in or out. They are
the exact digits the server sent, as strings. Convert on purpose:

```ts
import { decimalToNumber, decimalToScaled } from 'ctrader-fix-api';

decimalToNumber('1.08503'); // 1.08503, a float: fine for display
decimalToScaled('1.08503', 5); // 108503n, exact: use this for arithmetic
```

### Errors

| Class | Meaning |
|---|---|
| `FixOutcomeUnknownError` | An order, cancel or replace was sent and no answer was seen. It **may have been executed**. `clOrdId` names it; `cause` is `timeout`, `disconnected` or `not-resent` |
| `FixOrderRejectedError` | Execution Report with `150=8`; `text`, `report`, and `orderId` when the server gave one |
| `FixOrderEndedError` | The first answer to a new order was `150=4` (cancelled) or `150=C` (expired); `text`, `report` |
| `FixBusinessRejectError` | Business Message Reject (35=j); `text`, `refId`, `refMsgType` |
| `FixSessionRejectError` | Session Reject (35=3); `text`, `refSeqNum`, `refTagId`, `reason` |
| `FixOrderCancelRejectError` | Order Cancel Reject (35=9); `text`, `origClOrdId`, `responseTo` |
| `FixMarketDataRejectError` | Market Data Request Reject (35=Y); `text`, `reason`, `mdReqId` |
| `FixRequestFailedError` | A Security List or Position Report whose result code says the request was not served; `msgType`, `code` |
| `FixLogonError` | The server refused the Logon; `text` is its reason |
| `FixTimeoutError` | A read request (symbols, positions, status, subscribe) got no answer in time, or no answer to the Logon came. `partial` holds an incomplete list of positions or reports |
| `FixInboundGapError` | Through `onError`: messages from the server are lost for good. `beginSeqNo`, `endSeqNo`, and `discarded`, the ones that had arrived out of order and were not passed on |
| `FixConnectionError` | Not connected, could not connect, or the connection closed. For an order this means **nothing was sent** |
| `FixChecksumError`, `FixBodyLengthError`, `FixGarbageError` | A damaged frame, reported through `onError` |
| `FixParseError` | Through `onError`: a message from the server that is framed correctly and still cannot be read. As a rejection: an id from your own `generateId` that cannot be written as FIX. It is also what `encodeMessage` throws |

All extend `CTraderFixError`. The reject errors extend `FixRejectError` and carry the server's
text unchanged in `text`.

### When messages go wrong on the way in

- **A damaged frame** (wrong CheckSum or BodyLength) is reported and not counted. The next
  good message then shows a gap, and the client asks the server to send again.
- **A message with a correct length and checksum that cannot be read** is a message all the
  same, and used up a sequence number. The client answers it with a Reject (35=3), counts it,
  reports it through `onError`, and carries on. A field with an empty value (`58=`) is not an
  error: it is read as an empty string.
- **Messages that arrive ahead of sequence** are held back while the server is asked to send
  the missing ones again. If the server then skips them, or the session ends first, they are
  gone, and `onError` gets a `FixInboundGapError` that says which. An Execution Report among
  them means the state of an order changed without `onExecution` being called: ask again with
  `orderStatus()`, `massStatus()` and `positions()`.

### Lower layers

They are exported for those who want them: `encodeMessage`, `decodeMessage`, `FrameSplitter`,
`FixMessage` and the `Tag` and `MsgType` tables (the codec); `step` and `initialSessionState`
(the session as a pure function of state, input and time); `Transport`.

### The simulator

```ts
import { FixSimulator } from 'ctrader-fix-api/sim';

const sim = await FixSimulator.start({ seed: 1 }); // two free ports on 127.0.0.1
sim.setPrice(1, '1.08400', '1.08403'); // publishes, and fills resting orders it reaches
sim.faults.dropOnNext('D'); // cut the line when the next order arrives
sim.faults.ignoreNext('D'); // or swallow it without a word
sim.faults.loseNextMessage(); // or lose an answer, so that the client must ask again
await sim.stop();
```

Other switches: `silent`, `delayMs`, `dropConnections()`, `skipSequenceNumber()`,
`garbleNextFrame()`, `rejectNextOrder(text)`, `rejectNextCancel(text)`,
`sessionRejectNext(msgType, text)`. `sim.log` holds every message read and written. It is a
test tool and a model of the documentation, not of any real server's behaviour.

## Secrets

The password (tag 554) is replaced by `***` in debug lines, in the text of every error, and
when a message object is printed or serialised. An error about a value that cannot be sent
names the option and never quotes the value. The simulator stores a Logon in `sim.log` with
the password already replaced, and keeps its accounts where printing or serialising the
simulator does not show them. The demo example reads credentials from the environment; `.env`
is in `.gitignore`.

## What is not included

- **A message store and resend of application messages.** When the server asks for a resend,
  the client answers with a gap fill over the range that was asked for. That is deliberate: an
  order is never sent twice. An order in that range ends with `FixOutcomeUnknownError`.
- **A queue for messages that arrive out of order.** They are dropped while the resend is
  awaited, and reported if the resend does not bring them (see above).
- **Reconnection of the trade connection by default.** Turn it on with `reconnect: true` if
  you want it; pending requests are still never repeated.
- **Rate limiting, partial-fill bookkeeping, netted-account logic.** You get the reports as
  they are.
- **Browsers.** FIX needs a TCP socket.
- **A command-line tool.** The examples cover what one would do.

## What is tested

- **553 tests** in 10 files, all against local code: `npm test` needs no network and no
  credentials.
- **Codec:** every example message printed in Spotware's documentation is a fixture, with the
  page it came from (45 messages). Round trips, wrong checksums and lengths, frames cut at
  every byte position, noise before a frame, a large frame delivered one byte at a time, and a
  generated property-style test.
- **Session:** a table of state against input: logon, heartbeats, test requests, gaps,
  duplicates, messages held back and then skipped, resend requests with and without an end,
  both kinds of sequence reset, unreadable messages, silence, and logout.
- **Client against a scripted server that misbehaves** in ways the simulator does not: a
  message with an empty or unreadable field, a reject that names another request, fewer
  position or status reports than announced, reports that do not answer the request they name,
  a rejection without an order id, messages lost behind a gap, a Logon that is never answered.
- **Client against the simulator over real localhost sockets:** logon and logout on both
  connections, symbols, spot and depth streams, market, limit and stop orders, rejected
  orders, cancel and replace, order status, positions, an answer that never comes, a
  connection dropped in the middle of an order, a lost message and its resend, a damaged
  frame, a wrong password, several clients at once, and TLS with a throwaway certificate.
- **Against a real cTrader server: nothing yet.** No message of this package has been sent to
  one. The simulator was written from the same documentation as the client, so it cannot
  catch a wrong reading of it. Running `examples/demo-account.mjs` against a demo account is
  the missing step.
- One thing the fixtures showed: none of the documentation's example messages has a correct
  BodyLength and CheckSum as printed. 28 of the 45 verify once `live.` is removed from the
  CompID, and 2 more once a stray space is removed from SendingTime; the encoder reproduces
  those 30 byte for byte. Details are in [docs/protocol-notes.md](docs/protocol-notes.md).

## Related projects

Checked on 2026-12-13.

| Project | What it is |
|---|---|
| [`jspurefix`](https://www.npmjs.com/package/jspurefix) (npm) | Full FIX engine for Node |
| [`@boarteam/fix`](https://www.npmjs.com/package/@boarteam/fix) (npm) | Dictionary-driven FIX toolkit: parse, validate, encode |
| [`fixparser`](https://www.npmjs.com/package/fixparser) (npm) | FIX parser with its own licence terms |
| `quickfix-js`, `fixio`, `@homaiohq/napi-quickfix` (npm) | Other engines and bindings |
| [`spotware/cTraderFixPy`](https://github.com/spotware/cTraderFixPy) | Spotware's own Python package for the cTrader FIX API |
| [`ejtraderLabs/ejtraderCT`](https://github.com/ejtraderLabs/ejtraderCT) | Python cTrader FIX client |
| [`geminik23/ctrader-fix`](https://github.com/geminik23/ctrader-fix) | Rust cTrader FIX client |
| [`ctrader-one-api`](https://github.com/just-Luka/ctrader-one-api) | Sibling of this package: TypeScript client for the cTrader Open API (accounts, history, bars) |

## Development

```sh
npm install
npm run typecheck
npm test
npm run build
node examples/sim-quotes.mjs
node examples/sim-market-order.mjs
```

## Licence

MIT. cTrader is a trademark of Spotware Systems Ltd; this project is not affiliated with it.
Nothing here is financial advice. Trading leveraged products can lose more than you expect;
use a demo account until you know what your code does.
