// Deterministic hashing and review sampling (spec §5.4, D21). Pure: no node, pi or pew imports,
// no randomness, no clock. The decision to sample depends on the launch seed, the slice id and the
// gate's name only, so a replay cannot flip it.
import { utf8Encode } from "./text.ts";

/** FNV-1a, 32 bit, over the UTF-8 bytes of `text`; unsigned. */
export function fnv1a32(text: string): number {
  let h = 0x811c9dc5;
  for (const byte of utf8Encode(text)) h = Math.imul(h ^ byte, 0x01000193) >>> 0;
  return h;
}

/** MurmurHash3's 32-bit finalizer; unsigned. FNV-1a's high bits mix the last byte poorly, so
 * sequential slice ids would cluster without it. */
export function fmix32(x: number): number {
  let h = x >>> 0;
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

/** §5.4: `fmix32(fnv1a32(seed NUL sliceId NUL gate)) / 2^32 < rate`. `gate` is the gate's name, so
 * two sampled gates sample independently. Monotone in `rate`; 0 never, 1 always. */
export function sampled(seed: string, sliceId: string, gate: string, rate: number): boolean {
  return fmix32(fnv1a32(`${seed}\u0000${sliceId}\u0000${gate}`)) / 2 ** 32 < rate;
}
