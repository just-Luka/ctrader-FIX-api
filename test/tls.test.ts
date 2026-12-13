import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { FixConnectionError, QuoteClient, TradeClient } from '../src/index.js';
import { DEFAULT_SIM_ACCOUNT, FixSimulator } from '../src/sim/index.js';

// A throwaway self-signed certificate for 127.0.0.1, made with the openssl
// command when there is one. Nothing is fetched and nothing outlives the run.

const certDir = mkdtempSync(join(tmpdir(), 'fix-tls-test-'));
let certificate: { key: Buffer; cert: Buffer } | undefined;
try {
  execFileSync(
    'openssl',
    ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost', '-keyout', join(certDir, 'key.pem'), '-out', join(certDir, 'cert.pem')],
    { stdio: 'ignore', timeout: 20000 },
  );
  certificate = { key: readFileSync(join(certDir, 'key.pem')), cert: readFileSync(join(certDir, 'cert.pem')) };
} catch {
  certificate = undefined;
}

afterAll(() => {
  rmSync(certDir, { recursive: true, force: true });
});

describe.skipIf(certificate === undefined)('TLS', () => {
  it('runs both connections over TLS when the certificate is trusted', async () => {
    const sim = await FixSimulator.start({ tls: certificate! });
    try {
      const common = {
        host: sim.host,
        senderCompId: DEFAULT_SIM_ACCOUNT.senderCompId,
        password: DEFAULT_SIM_ACCOUNT.password,
        tlsOptions: { ca: certificate!.cert },
      };
      // `tls` is left at its default, which is on.
      const quotes = await QuoteClient.connect({ ...common, port: sim.quotePort });
      const trade = await TradeClient.connect({ ...common, port: sim.tradePort });
      try {
        let bid: string | undefined;
        await quotes.subscribeSpots(1, spot => (bid = spot.bid));
        expect(bid).toBe(sim.price(1).bid);
        const accepted = await trade.marketOrder({ symbolId: 1, side: 'BUY', quantity: 1000 });
        expect(accepted.execType).toBe('NEW');
      } finally {
        await quotes.close();
        await trade.close();
      }
    } finally {
      await sim.stop();
    }
  });

  it('refuses a certificate it has no reason to trust', async () => {
    const sim = await FixSimulator.start({ tls: certificate! });
    try {
      const error = await TradeClient.connect({
        host: sim.host,
        port: sim.tradePort,
        senderCompId: DEFAULT_SIM_ACCOUNT.senderCompId,
        password: DEFAULT_SIM_ACCOUNT.password,
      }).then(
        () => undefined,
        (reason: unknown) => reason,
      );
      expect(error).toBeInstanceOf(FixConnectionError);
      expect((error as Error).message).toMatch(/self[- ]signed/i);
      expect(sim.received('A')).toHaveLength(0);
    } finally {
      await sim.stop();
    }
  });

  it('does not talk plain text to a TLS port by accident', async () => {
    const sim = await FixSimulator.start({ tls: certificate! });
    try {
      const error = await TradeClient.connect({
        host: sim.host,
        port: sim.tradePort,
        tls: false,
        senderCompId: DEFAULT_SIM_ACCOUNT.senderCompId,
        password: DEFAULT_SIM_ACCOUNT.password,
        logonTimeoutMs: 300,
      }).then(
        () => undefined,
        (reason: unknown) => reason,
      );
      expect(error).toBeInstanceOf(Error);
      expect(sim.sessionCount).toBe(0);
    } finally {
      await sim.stop();
    }
  });
});
