import {
  QuoteClient,
  TradeClient,
  type ClientOptions,
  type ExecutionReport,
} from '../src/index.js';
import { DEFAULT_SIM_ACCOUNT, type FixSimulator } from '../src/sim/index.js';

/** Client options that point at a running simulator. */
export function simOptions(sim: FixSimulator, kind: 'QUOTE' | 'TRADE', extra: Partial<ClientOptions> = {}): ClientOptions {
  return {
    host: sim.host,
    port: kind === 'QUOTE' ? sim.quotePort : sim.tradePort,
    tls: false,
    senderCompId: DEFAULT_SIM_ACCOUNT.senderCompId,
    password: DEFAULT_SIM_ACCOUNT.password,
    requestTimeoutMs: 2000,
    ...extra,
  };
}

export function connectQuote(sim: FixSimulator, extra: Partial<ClientOptions> = {}): Promise<QuoteClient> {
  return QuoteClient.connect(simOptions(sim, 'QUOTE', extra));
}

export function connectTrade(sim: FixSimulator, extra: Partial<ClientOptions> = {}): Promise<TradeClient> {
  return TradeClient.connect(simOptions(sim, 'TRADE', extra));
}

/** Records every execution report of a trade client. */
export function recordExecutions(trade: TradeClient): ExecutionReport[] {
  const reports: ExecutionReport[] = [];
  trade.onExecution(report => reports.push(report));
  return reports;
}
