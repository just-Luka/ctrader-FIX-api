import * as net from 'node:net';
import * as tls from 'node:tls';
import { FixConnectionError } from '../errors.js';

export interface TransportOptions {
  host: string;
  port: number;
  /** Wrap the connection in TLS. */
  tls: boolean;
  /** Extra options for `tls.connect`, such as `ca` for a private certificate. */
  tlsOptions?: tls.ConnectionOptions;
  /** Give up when the connection (and the TLS handshake) takes longer than this. */
  connectTimeoutMs: number;
}

export interface TransportHandlers {
  onData(chunk: Buffer): void;
  /** Called once, when the socket is gone for any reason other than `close()`. */
  onClose(error?: Error): void;
}

/**
 * One TCP or TLS connection. It does nothing but move bytes: connect with a
 * timeout, write, hand received chunks on, and close cleanly. It never
 * reconnects by itself and never writes anything a caller did not hand it.
 */
export class Transport {
  private socket: net.Socket | null = null;
  private closedByUs = false;
  private closeNotified = false;

  constructor(
    private readonly options: TransportOptions,
    private readonly handlers: TransportHandlers,
  ) {}

  get isOpen(): boolean {
    return this.socket !== null && !this.socket.destroyed && this.socket.writable;
  }

  /** Opens the connection. Rejects with `FixConnectionError` on failure or timeout. */
  connect(): Promise<void> {
    if (this.socket !== null) {
      return Promise.reject(new FixConnectionError('Transport was already opened'));
    }
    const { host, port, connectTimeoutMs } = this.options;
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const socket: net.Socket = this.options.tls
        ? tls.connect({ host, port, servername: net.isIP(host) ? undefined : host, ...this.options.tlsOptions })
        : net.connect({ host, port });
      this.socket = socket;
      socket.setNoDelay(true);

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.closedByUs = true;
        socket.destroy();
        reject(new FixConnectionError(`Connecting to ${host}:${port} timed out after ${connectTimeoutMs} ms`));
      }, connectTimeoutMs);

      socket.once(this.options.tls ? 'secureConnect' : 'connect', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      });
      socket.on('data', (chunk: Buffer) => {
        if (!this.closedByUs) this.handlers.onData(chunk);
      });
      let lastError: Error | undefined;
      socket.on('error', (error: Error) => {
        lastError = error;
      });
      socket.on('close', () => {
        clearTimeout(timer);
        if (!settled) {
          settled = true;
          reject(
            new FixConnectionError(
              `Could not connect to ${host}:${port}${lastError ? `: ${lastError.message}` : ''}`,
              lastError ? { cause: lastError } : undefined,
            ),
          );
          return;
        }
        if (!this.closedByUs && !this.closeNotified) {
          this.closeNotified = true;
          this.handlers.onClose(lastError);
        }
      });
    });
  }

  /** Writes bytes. Throws `FixConnectionError` when the socket is not open. */
  write(bytes: Uint8Array): void {
    if (this.socket === null || !this.isOpen) {
      throw new FixConnectionError('The connection is not open');
    }
    this.socket.write(bytes);
  }

  /**
   * Closes the connection: flushes what was written, then ends the socket and
   * waits for it to close. Falls back to destroying it after `graceMs`.
   * `onClose` is not called for a close requested here.
   */
  close(graceMs = 1000): Promise<void> {
    const socket = this.socket;
    this.closedByUs = true;
    if (socket === null || socket.destroyed) return Promise.resolve();
    return new Promise<void>(resolve => {
      const timer = setTimeout(() => socket.destroy(), graceMs);
      socket.once('close', () => {
        clearTimeout(timer);
        resolve();
      });
      socket.end();
    });
  }

  /** Drops the connection at once, without flushing. */
  destroy(): void {
    this.closedByUs = true;
    this.socket?.destroy();
  }
}
