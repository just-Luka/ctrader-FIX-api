/** How to wait between reconnection attempts. */
export interface ReconnectOptions {
  /** Delay before the first attempt, in milliseconds. Defaults to 1000. */
  initialDelayMs?: number;
  /** The delay never grows beyond this. Defaults to 30000. */
  maxDelayMs?: number;
  /** The delay is multiplied by this after each failed attempt. Defaults to 2. */
  factor?: number;
  /**
   * Share of each delay that is randomised, from 0 (none) to 1 (anything
   * between zero and the full delay). Defaults to 0.5. Jitter keeps many
   * clients from reconnecting at the same instant.
   */
  jitter?: number;
  /** Give up after this many failed attempts in a row. Defaults to no limit. */
  maxAttempts?: number;
}

export interface ResolvedReconnectOptions {
  readonly initialDelayMs: number;
  readonly maxDelayMs: number;
  readonly factor: number;
  readonly jitter: number;
  readonly maxAttempts: number;
}

export function resolveReconnectOptions(options: ReconnectOptions = {}): ResolvedReconnectOptions {
  const resolved = {
    initialDelayMs: options.initialDelayMs ?? 1000,
    maxDelayMs: options.maxDelayMs ?? 30000,
    factor: options.factor ?? 2,
    jitter: options.jitter ?? 0.5,
    maxAttempts: options.maxAttempts ?? Number.POSITIVE_INFINITY,
  };
  if (!(resolved.initialDelayMs >= 0) || !(resolved.maxDelayMs >= resolved.initialDelayMs)) {
    throw new RangeError('Reconnect delays must satisfy 0 <= initialDelayMs <= maxDelayMs');
  }
  if (!(resolved.factor >= 1)) throw new RangeError('Reconnect factor must be at least 1');
  if (!(resolved.jitter >= 0 && resolved.jitter <= 1)) throw new RangeError('Reconnect jitter must be between 0 and 1');
  return resolved;
}

/**
 * The delay before reconnection attempt number `attempt` (1 for the first):
 * `initialDelayMs * factor^(attempt-1)`, capped at `maxDelayMs`, of which the
 * `jitter` share is replaced by a random amount. `random` returns a number in
 * [0, 1) and can be replaced in tests.
 */
export function backoffDelay(
  attempt: number,
  options: ResolvedReconnectOptions,
  random: () => number = Math.random,
): number {
  const exponent = Math.max(0, attempt - 1);
  const raw = options.initialDelayMs * Math.pow(options.factor, exponent);
  const capped = Math.min(options.maxDelayMs, raw);
  const fixed = capped * (1 - options.jitter);
  return Math.round(fixed + capped * options.jitter * random());
}
