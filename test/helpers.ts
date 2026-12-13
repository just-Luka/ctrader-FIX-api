import { computeChecksum, formatChecksum } from '../src/codec/index.js';

/**
 * Builds a frame with a correct BodyLength and CheckSum from raw `tag=value`
 * texts, whatever they contain: an empty value, a tag that is not a number.
 * The encoder refuses to write such fields, a peer may still send them.
 */
export function rawFrame(parts: readonly string[]): Buffer {
  const body = parts.map(part => `${part}\x01`).join('');
  const head = Buffer.from(`8=FIX.4.4\x019=${Buffer.byteLength(body, 'latin1')}\x01${body}`, 'latin1');
  return Buffer.concat([head, Buffer.from(`10=${formatChecksum(computeChecksum(head))}\x01`, 'latin1')]);
}

/** Turns documentation notation ("|" for SOH) into wire bytes. */
export function wire(text: string): Buffer {
  const terminated = text.endsWith('|') ? text : `${text}|`;
  return Buffer.from(terminated.replaceAll('|', '\x01'), 'latin1');
}

/** A small deterministic generator for property-style tests (a linear congruential one). */
export function lcg(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

export function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/** Polls until `check` returns something truthy, or fails after `timeoutMs`. */
export async function waitFor<T>(check: () => T | undefined | false | null, timeoutMs = 3000, what = 'condition'): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out after ${timeoutMs} ms waiting for ${what}`);
    await sleep(5);
  }
}
