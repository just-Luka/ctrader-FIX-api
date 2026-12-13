// Connects to a real cTrader DEMO account over FIX. By default it only reads:
// symbols, a few prices, open positions and pending orders. With --trade it
// also places one market order, which you must spell out in full.
//
// Credentials come from the environment, never from this file. In cTrader
// they are under the cog icon -> FIX API (see the README):
//
//   CTRADER_FIX_HOST            host name shown there
//   CTRADER_FIX_SENDER_COMP_ID  SenderCompID shown there, starting with "demo."
//   CTRADER_FIX_PASSWORD        the FIX password of the account
//
// Optional:
//
//   CTRADER_FIX_QUOTE_PORT      port of the price connection (default 5211, TLS)
//   CTRADER_FIX_TRADE_PORT      port of the trade connection (default 5212, TLS)
//   CTRADER_FIX_TLS=off         plain TCP instead (defaults then 5201 and 5202)
//   CTRADER_FIX_SYMBOL_ID       FIX symbol id to show prices for (default 1)
//   CTRADER_FIX_DEBUG=1         print every message, with the password masked
//
//   npm run build
//   node --env-file=.env examples/demo-account.mjs
//   node --env-file=.env examples/demo-account.mjs --trade --symbol 1 --side buy --quantity 1000
//
// A SenderCompID that does not start with "demo." is refused: this script
// never passes `allowLive`. A market order on a demo account still opens a
// real demo position; close it in cTrader afterwards.

import {
  FixBusinessRejectError,
  FixOutcomeUnknownError,
  FixTimeoutError,
  QuoteClient,
  TradeClient,
  environmentOf,
} from 'ctrader-fix-api';

const env = process.env;
const args = process.argv.slice(2);

function fail(message) {
  console.error(message);
  process.exit(1);
}

function option(name) {
  const at = args.indexOf(`--${name}`);
  return at === -1 ? undefined : args[at + 1];
}

const host = env.CTRADER_FIX_HOST;
const senderCompId = env.CTRADER_FIX_SENDER_COMP_ID;
const password = env.CTRADER_FIX_PASSWORD;
if (!host || !senderCompId || !password) {
  fail('Set CTRADER_FIX_HOST, CTRADER_FIX_SENDER_COMP_ID and CTRADER_FIX_PASSWORD. See the comment at the top of this file.');
}
if (environmentOf(senderCompId) !== 'demo') {
  fail('This script only runs against a demo account: the SenderCompID must start with "demo.".');
}

const useTls = (env.CTRADER_FIX_TLS ?? 'on').toLowerCase() !== 'off';
const debug = env.CTRADER_FIX_DEBUG ? line => console.error(line) : undefined;
const symbolId = Number(env.CTRADER_FIX_SYMBOL_ID ?? '1');
if (!Number.isInteger(symbolId) || symbolId < 0) fail('CTRADER_FIX_SYMBOL_ID must be a whole number.');

function portFrom(name) {
  if (env[name] === undefined) return undefined; // the client picks the usual port
  const port = Number(env[name]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) fail(`${name} must be a port number.`);
  return port;
}

function connectionOptions(portName) {
  const options = { host, senderCompId, password, tls: useTls };
  const port = portFrom(portName);
  if (port !== undefined) options.port = port;
  if (debug) options.debug = debug;
  return options;
}

// Work out the order before connecting, so that a typing mistake costs nothing.
let order;
if (args.includes('--trade')) {
  const side = (option('side') ?? '').toUpperCase();
  const quantity = option('quantity');
  const orderSymbol = Number(option('symbol'));
  if ((side !== 'BUY' && side !== 'SELL') || !quantity || !Number.isInteger(orderSymbol)) {
    fail('--trade needs all of: --symbol <FIX symbol id> --side buy|sell --quantity <units>');
  }
  order = { symbolId: orderSymbol, side, quantity };
}

// --- price connection ----------------------------------------------------------

const quotes = await QuoteClient.connect(connectionOptions('CTRADER_FIX_QUOTE_PORT'));
// Whatever goes wrong from here on, the connection is logged out and closed.
try {
  console.log(`Price connection: logged on (${quotes.environment})`);

  const symbols = await quotes.symbols();
  console.log(`${symbols.length} symbols; the first few: ${symbols.slice(0, 8).map(s => `${s.id}=${s.name ?? '?'}`).join(', ')}`);

  let seen = 0;
  await new Promise(resolve => {
    const timer = setTimeout(resolve, 10_000);
    quotes
      .subscribeSpots(symbolId, spot => {
        console.log(`symbol ${spot.symbolId}  bid ${spot.bid ?? '-'}  ask ${spot.ask ?? '-'}`);
        if (++seen >= 5) {
          clearTimeout(timer);
          resolve();
        }
      })
      .catch(error => {
        console.log(`No prices for symbol ${symbolId}: ${error.message}`);
        clearTimeout(timer);
        resolve();
      });
  });
} finally {
  await quotes.close();
  console.log('Price connection: closed');
}

// --- trade connection ----------------------------------------------------------

const trade = await TradeClient.connect(connectionOptions('CTRADER_FIX_TRADE_PORT'));
// The same here: an error below must not leave the trade connection open.
try {
  console.log(`Trade connection: logged on (${trade.environment})`);
  trade.onError(error => console.log(`reported by the client: ${error.name}: ${error.message}`));
  trade.onExecution(report => {
    console.log(
      `execution report: ${report.execType} status ${report.ordStatus}  ClOrdID ${report.clOrdId ?? '-'}` +
        `  order ${report.orderId ?? '-'}  filled ${report.cumQty ?? '-'} of ${report.orderQty ?? '-'}` +
        (report.avgPx ? `  at ${report.avgPx}` : '') +
        (report.text ? `  (${report.text})` : ''),
    );
  });

  try {
    const positions = await trade.positions();
    console.log(`${positions.length} open position(s)`);
    for (const position of positions) {
      console.log(`  ${position.positionId}: ${position.side ?? '-'} ${position.quantity} of symbol ${position.symbolId} at ${position.avgPrice ?? '-'}`);
    }
  } catch (error) {
    if (!(error instanceof FixTimeoutError)) throw error;
    // Fewer reports than the server announced, or none: not a list to rely on.
    console.log(`Positions: ${error.message}`);
  }

  try {
    const pending = await trade.massStatus();
    console.log(`${pending.length} order(s) on the server`);
  } catch (error) {
    if (error instanceof FixBusinessRejectError) {
      // The documentation says the server answers with a reject when it finds none.
      console.log(`Order mass status: ${error.text ?? 'rejected without text'}`);
    } else if (error instanceof FixTimeoutError) {
      console.log(`Order mass status: ${error.message}`);
    } else {
      throw error;
    }
  }

  if (order) {
    console.log(`Sending a market order on the demo account: ${order.side} ${order.quantity} of symbol ${order.symbolId}`);
    try {
      const accepted = await trade.marketOrder(order);
      console.log(`Answered with ${accepted.execType}; position ${accepted.positionId ?? '-'}`);
      // Give the fill a moment to arrive before logging out.
      await new Promise(resolve => setTimeout(resolve, 3000));
    } catch (error) {
      if (error instanceof FixOutcomeUnknownError) {
        console.log(`${error.message}`);
        console.log('Not sending it again. Look at the account in cTrader.');
      } else {
        console.log(`The order did not go through: ${error.name}: ${error.message}`);
      }
    }
  }
} finally {
  await trade.close();
  console.log('Trade connection: closed');
}
