import { decimalToScaled, scaledToDecimal } from '../codec/decimal.js';
import { CTraderFixError } from '../errors.js';

/** An instrument the simulator knows, with its opening prices as decimal text. */
export interface SimSymbol {
  /** FIX symbol id (55). */
  id: number;
  /** SymbolName (1007). */
  name: string;
  /** SymbolDigits (1008): decimal places of the price. */
  digits: number;
  /** Opening bid. */
  bid: string;
  /** Opening ask. */
  ask: string;
}

export const DEFAULT_SYMBOLS: readonly SimSymbol[] = [
  { id: 1, name: 'EURUSD', digits: 5, bid: '1.08500', ask: '1.08503' },
  { id: 2, name: 'GBPUSD', digits: 5, bid: '1.27100', ask: '1.27105' },
  { id: 4, name: 'USDJPY', digits: 3, bid: '151.200', ask: '151.204' },
  { id: 41, name: 'XAUUSD', digits: 2, bid: '2350.10', ask: '2350.45' },
];

/** A small seeded generator (mulberry32): the same seed gives the same prices every run. */
export function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface SymbolState {
  readonly info: SimSymbol;
  /** Prices as integers scaled by 10^digits, so no arithmetic touches a float. */
  bid: bigint;
  ask: bigint;
}

export interface Quote {
  bid: string;
  ask: string;
}

export interface DepthLevel {
  side: 'BID' | 'ASK';
  price: string;
  size: string;
}

/** Prices of the simulated market: a deterministic random walk in whole price steps. */
export class Market {
  private readonly symbols = new Map<number, SymbolState>();
  private readonly random: () => number;

  constructor(symbols: readonly SimSymbol[], seed: number) {
    this.random = seededRandom(seed);
    for (const info of symbols) {
      if (!Number.isInteger(info.id) || info.id < 0) throw new CTraderFixError(`Invalid symbol id: ${String(info.id)}`);
      const bid = decimalToScaled(info.bid, info.digits);
      const ask = decimalToScaled(info.ask, info.digits);
      if (bid <= 0n || ask < bid) throw new CTraderFixError(`Invalid opening prices for ${info.name}`);
      this.symbols.set(info.id, { info, bid, ask });
    }
  }

  list(): SimSymbol[] {
    return [...this.symbols.values()].map(state => state.info);
  }

  info(symbolId: number): SimSymbol | undefined {
    return this.symbols.get(symbolId)?.info;
  }

  quote(symbolId: number): Quote {
    const state = this.mustGet(symbolId);
    return {
      bid: scaledToDecimal(state.bid, state.info.digits),
      ask: scaledToDecimal(state.ask, state.info.digits),
    };
  }

  /** Three levels on each side, derived from the current bid and ask. */
  depth(symbolId: number): DepthLevel[] {
    const state = this.mustGet(symbolId);
    const sizes = ['1000000', '2000000', '3000000'];
    const levels: DepthLevel[] = [];
    sizes.forEach((size, index) => {
      levels.push({ side: 'ASK', price: scaledToDecimal(state.ask + BigInt(index), state.info.digits), size });
    });
    sizes.forEach((size, index) => {
      levels.push({ side: 'BID', price: scaledToDecimal(state.bid - BigInt(index), state.info.digits), size });
    });
    return levels;
  }

  setPrice(symbolId: number, bid: string, ask: string): void {
    const state = this.mustGet(symbolId);
    const newBid = decimalToScaled(bid, state.info.digits);
    const newAsk = decimalToScaled(ask, state.info.digits);
    if (newBid <= 0n || newAsk < newBid) throw new CTraderFixError('bid must be above zero and not above ask');
    state.bid = newBid;
    state.ask = newAsk;
  }

  /** Moves every price by -3 to +3 steps, keeping the spread. Returns the ids whose price changed. */
  tick(): number[] {
    const changed: number[] = [];
    for (const state of this.symbols.values()) {
      const move = BigInt(Math.floor(this.random() * 7) - 3);
      if (move === 0n || state.bid + move <= 3n) continue;
      state.bid += move;
      state.ask += move;
      changed.push(state.info.id);
    }
    return changed;
  }

  private mustGet(symbolId: number): SymbolState {
    const state = this.symbols.get(symbolId);
    if (state === undefined) throw new CTraderFixError(`The simulator has no symbol ${symbolId}`);
    return state;
  }
}
