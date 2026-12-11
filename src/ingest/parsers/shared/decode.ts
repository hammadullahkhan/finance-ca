/**
 * Bank CSV exports are UTF-8 (often with a byte-order mark), but a file saved
 * by Excel on Windows, or a French-language export, can be Windows-1252: there
 * "É" is the single byte 0xC9, which UTF-8 decoding turns into U+FFFD. That
 * garbles the merchant and stops keyword rules matching (CLINIQUE MÉDICALE would
 * miss its health rule and be shown unredacted). So: valid UTF-8 is read as
 * UTF-8; anything else as Windows-1252, which maps every byte to a character.
 */
// Windows-1252 bytes 0x80–0x9F, where it differs from Latin-1: Node 22's 'windows-1252' TextDecoder
// decodes them as Latin-1 control characters (’ → U+0092), so the table is applied here, the same on every
// Node version. The five bytes 1252 leaves undefined keep their Latin-1 meaning, as WHATWG specifies.
const CP1252_HIGH = '€\u0081‚ƒ„…†‡ˆ‰Š‹Œ\u008dŽ\u008f\u0090‘’“”•–—˜™š›œ\u009džŸ';

function decodeCp1252(bytes: Uint8Array): string {
  return new TextDecoder('latin1').decode(bytes).replace(/[\u0080-\u009f]/g, (c) => CP1252_HIGH[c.charCodeAt(0) - 0x80] ?? c); // not-a-figure: code point offset
}

/** `partial`: the bytes are a prefix (sniffing), so a multi-byte character cut at the end is not an error. */
export function decodeText(bytes: Uint8Array, opts: { partial?: boolean } = {}): string {
  // UTF-16 (Excel's "Unicode" save) announces itself with a byte-order mark. Its ASCII bytes alternate with
  // zero bytes, which are valid UTF-8, so without this check it would decode to garbage instead of failing.
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes);
  try {
    // A new decoder each time: a streaming decode leaves the cut character's bytes behind in it.
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: opts.partial === true });
  } catch {
    return decodeCp1252(bytes);
  }
}
