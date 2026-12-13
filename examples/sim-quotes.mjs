// Streams spot prices and one depth snapshot from the built-in simulator.
// Nothing here touches the network beyond localhost.
//
//   npm run build && node examples/sim-quotes.mjs

import { QuoteClient } from 'ctrader-fix-api';
import { FixSimulator, DEFAULT_SIM_ACCOUNT } from 'ctrader-fix-api/sim';

// The simulator's prices follow a random walk fixed by the seed, one step per
// call to tick(), so every run prints the same numbers.
const sim = await FixSimulator.start({ seed: 7 });

const quotes = await QuoteClient.connect({
  host: sim.host,
  port: sim.quotePort,
  tls: false, // the simulator speaks plain TCP on localhost
  senderCompId: DEFAULT_SIM_ACCOUNT.senderCompId,
  password: DEFAULT_SIM_ACCOUNT.password,
});
console.log(`Logged on to the price connection (${quotes.environment})`);

const symbols = await quotes.symbols();
console.log('Symbols:', symbols.map(s => `${s.id}=${s.name}`).join(', '));
const eurusd = symbols.find(s => s.name === 'EURUSD');

let onSpot = () => {};
const stopSpots = await quotes.subscribeSpots(eurusd.id, spot => {
  console.log(`EURUSD  bid ${spot.bid}  ask ${spot.ask}`);
  onSpot();
});
// The subscription itself delivered the first price. Step the market until
// four more have arrived.
for (let shown = 1; shown < 5; ) {
  const before = sim.price(eurusd.id).bid;
  sim.tick();
  if (sim.price(eurusd.id).bid === before) continue; // this step left EURUSD where it was
  await new Promise(resolve => (onSpot = resolve));
  shown += 1;
}
await stopSpots();

let firstBook;
const snapshot = new Promise(resolve => (firstBook = resolve));
const stopDepth = await quotes.subscribeDepth(eurusd.id, book => {
  if (book.snapshot) firstBook(book);
});
const book = await snapshot;
console.log('Depth, best first:');
for (const level of book.asks) console.log(`  ask ${level.price} x ${level.size}`);
for (const level of book.bids) console.log(`  bid ${level.price} x ${level.size}`);
await stopDepth();

await quotes.close();
await sim.stop();
console.log('Logged out');
