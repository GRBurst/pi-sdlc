// The one byte helper of the core (spec §8; review note N3). Pure: the core has no host text encoder
// (`types: []`), so every byte cap of it counts through `utf8Bytes`, and the hashes read the bytes
// `utf8Encode` gives. A lone surrogate is U+FFFD (3 bytes), as a host encoder writes it.

/** UTF-8 encoding of a string, by hand; a lone surrogate encodes as U+FFFD. */
export function utf8Encode(text: string): number[] {
  const out: number[] = [];
  for (const ch of text) {
    let cp = ch.codePointAt(0) as number;
    if (cp >= 0xd800 && cp <= 0xdfff) cp = 0xfffd;
    if (cp < 0x80) out.push(cp);
    else if (cp < 0x800) out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    else if (cp < 0x10000) out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    else out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
  }
  return out;
}

/** The number of bytes of `text` in UTF-8: `utf8Encode(text).length` without the array. */
export function utf8Bytes(text: string): number {
  let n = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) as number;
    // A lone surrogate (0xd800-0xdfff) is a 3-byte U+FFFD, like any code point below 0x10000.
    n += cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
  }
  return n;
}

/** Free text (a goal, a claim, hunk context, a tool's stderr) as one line: whitespace runs and every unsafe
 * character (C0/C1 controls, U+2028/U+2029, the bidi embeddings, overrides and isolates) become one blank; trimmed. */
export const oneLine = (s: string): string => s.replace(/[\s\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069]+/gu, " ").trim();
