import * as net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { FixConnectionError } from '../src/errors.js';
import { Transport, backoffDelay, resolveReconnectOptions } from '../src/transport/index.js';
import { sleep, waitFor } from './helpers.js';

const servers: net.Server[] = [];
const sockets: net.Socket[] = [];

function listen(onSocket: (socket: net.Socket) => void): Promise<number> {
  const server = net.createServer(socket => {
    sockets.push(socket);
    socket.on('error', () => {});
    onSocket(socket);
  });
  servers.push(server);
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port)));
}

async function freePort(): Promise<number> {
  const server = net.createServer();
  const port = await new Promise<number>(resolve => server.listen(0, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port)));
  await new Promise(resolve => server.close(resolve));
  return port;
}

afterEach(async () => {
  sockets.splice(0).forEach(socket => socket.destroy());
  await Promise.all(servers.splice(0).map(server => new Promise(resolve => server.close(resolve))));
});

describe('Transport over TCP', () => {
  it('connects, moves bytes both ways and closes cleanly', async () => {
    const received: Buffer[] = [];
    let serverSawEnd = false;
    const port = await listen(socket => {
      socket.on('data', chunk => socket.write(Buffer.concat([Buffer.from('echo:'), chunk])));
      socket.on('end', () => {
        serverSawEnd = true;
        socket.end();
      });
    });
    let closes = 0;
    const transport = new Transport(
      { host: '127.0.0.1', port, tls: false, connectTimeoutMs: 1000 },
      { onData: chunk => received.push(chunk), onClose: () => (closes += 1) },
    );
    expect(transport.isOpen).toBe(false);
    await transport.connect();
    expect(transport.isOpen).toBe(true);
    transport.write(Buffer.from('hello'));
    await waitFor(() => Buffer.concat(received).toString() === 'echo:hello', 2000, 'the echo');

    await transport.close();
    expect(transport.isOpen).toBe(false);
    expect(serverSawEnd).toBe(true);
    // A close that was asked for is not reported as a loss.
    expect(closes).toBe(0);
    expect(() => transport.write(Buffer.from('x'))).toThrow(FixConnectionError);
    await transport.close(); // twice is harmless
  });

  it('reports a connection the other side closes, once', async () => {
    const port = await listen(socket => setTimeout(() => socket.destroy(), 20));
    let closes = 0;
    const transport = new Transport(
      { host: '127.0.0.1', port, tls: false, connectTimeoutMs: 1000 },
      { onData: () => {}, onClose: () => (closes += 1) },
    );
    await transport.connect();
    await waitFor(() => closes === 1, 2000, 'the close');
    await sleep(30);
    expect(closes).toBe(1);
    expect(transport.isOpen).toBe(false);
  });

  it('rejects when nothing listens', async () => {
    const port = await freePort();
    const transport = new Transport({ host: '127.0.0.1', port, tls: false, connectTimeoutMs: 1000 }, { onData: () => {}, onClose: () => {} });
    const error = await transport.connect().then(
      () => undefined,
      (reason: unknown) => reason,
    );
    expect(error).toBeInstanceOf(FixConnectionError);
    expect((error as Error).message).toContain(`Could not connect to 127.0.0.1:${port}`);
    expect((error as Error).message).toContain('ECONNREFUSED');
  });

  it('gives up when the connection is not ready in time', async () => {
    // A TLS handshake against a server that accepts the socket and stays mute never completes.
    const port = await listen(() => {});
    let closes = 0;
    const transport = new Transport({ host: '127.0.0.1', port, tls: true, connectTimeoutMs: 120 }, { onData: () => {}, onClose: () => (closes += 1) });
    const started = Date.now();
    const error = await transport.connect().then(
      () => undefined,
      (reason: unknown) => reason,
    );
    expect(error).toBeInstanceOf(FixConnectionError);
    expect((error as Error).message).toBe(`Connecting to 127.0.0.1:${port} timed out after 120 ms`);
    expect(Date.now() - started).toBeLessThan(1500);
    await sleep(30);
    expect(closes).toBe(0);
  });

  it('refuses to be opened twice', async () => {
    const port = await listen(() => {});
    const transport = new Transport({ host: '127.0.0.1', port, tls: false, connectTimeoutMs: 1000 }, { onData: () => {}, onClose: () => {} });
    await transport.connect();
    await expect(transport.connect()).rejects.toBeInstanceOf(FixConnectionError);
    transport.destroy();
    expect(transport.isOpen).toBe(false);
  });
});

describe('reconnect back-off', () => {
  it('has the documented defaults', () => {
    expect(resolveReconnectOptions()).toEqual({ initialDelayMs: 1000, maxDelayMs: 30000, factor: 2, jitter: 0.5, maxAttempts: Number.POSITIVE_INFINITY });
  });

  it('grows by the factor and stops at the cap', () => {
    const options = resolveReconnectOptions({ initialDelayMs: 100, maxDelayMs: 1000, factor: 2, jitter: 0 });
    expect([1, 2, 3, 4, 5, 6, 50].map(attempt => backoffDelay(attempt, options))).toEqual([100, 200, 400, 800, 1000, 1000, 1000]);
    expect(backoffDelay(0, options)).toBe(100);
    expect(backoffDelay(5000, options)).toBe(1000); // no overflow into Infinity or NaN
  });

  it('randomises only the jitter share of each delay', () => {
    const half = resolveReconnectOptions({ initialDelayMs: 1000, maxDelayMs: 8000, jitter: 0.5 });
    expect(backoffDelay(1, half, () => 0)).toBe(500);
    expect(backoffDelay(1, half, () => 0.5)).toBe(750);
    expect(backoffDelay(1, half, () => 0.999999)).toBe(1000);
    const full = resolveReconnectOptions({ initialDelayMs: 1000, maxDelayMs: 8000, jitter: 1 });
    expect(backoffDelay(3, full, () => 0)).toBe(0);
    expect(backoffDelay(3, full, () => 0.25)).toBe(1000);
    for (let attempt = 1; attempt <= 12; attempt++) {
      const delay = backoffDelay(attempt, half);
      expect(delay).toBeGreaterThanOrEqual(Math.min(8000, 1000 * 2 ** (attempt - 1)) / 2);
      expect(delay).toBeLessThanOrEqual(8000);
    }
  });

  it('refuses settings that make no sense', () => {
    expect(() => resolveReconnectOptions({ initialDelayMs: -1 })).toThrow(RangeError);
    expect(() => resolveReconnectOptions({ initialDelayMs: 500, maxDelayMs: 100 })).toThrow(RangeError);
    expect(() => resolveReconnectOptions({ factor: 0.5 })).toThrow(RangeError);
    expect(() => resolveReconnectOptions({ jitter: 1.5 })).toThrow(RangeError);
    expect(() => resolveReconnectOptions({ jitter: Number.NaN })).toThrow(RangeError);
  });
});
