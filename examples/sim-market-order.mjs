// Places a market order on the built-in simulator and prints every execution
// report, then the open positions. Nothing here touches the network beyond
// localhost.
//
//   npm run build && node examples/sim-market-order.mjs

import { TradeClient } from 'ctrader-fix-api';
import { FixSimulator, DEFAULT_SIM_ACCOUNT } from 'ctrader-fix-api/sim';

const sim = await FixSimulator.start({ seed: 7 });

// Ids are generated here so that the output is the same on every run. In real
// use, leave `generateId` out or supply ids that are unique across restarts.
let n = 0;
const trade = await TradeClient.connect({
  host: sim.host,
  port: sim.tradePort,
  tls: false, // the simulator speaks plain TCP on localhost
  senderCompId: DEFAULT_SIM_ACCOUNT.senderCompId,
  password: DEFAULT_SIM_ACCOUNT.password,
  generateId: () => `example-${++n}`,
});
console.log(`Logged on to the trade connection (${trade.environment})`);

let filled;
const fill = new Promise(resolve => (filled = resolve));
trade.onExecution(report => {
  console.log(
    `execution report: ${report.execType.padEnd(5)} status ${report.ordStatus}` +
      `  ClOrdID ${report.clOrdId}  order ${report.orderId}` +
      `  filled ${report.cumQty} of ${report.orderQty}` +
      (report.avgPx ? `  at ${report.avgPx}` : ''),
  );
  if (report.execType === 'TRADE') filled(report);
});

const accepted = await trade.marketOrder({ symbolId: 1, side: 'BUY', quantity: '10000' });
console.log(`marketOrder() resolved with ${accepted.execType}; position ${accepted.positionId}`);
await fill;

for (const position of await trade.positions()) {
  console.log(
    `position ${position.positionId}: ${position.side} ${position.quantity} of symbol ${position.symbolId} at ${position.avgPrice}`,
  );
}

await trade.close();
await sim.stop();
console.log('Logged out');
