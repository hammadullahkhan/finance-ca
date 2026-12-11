/**
 * Bank CSV exports are UTF-8 (often with a byte-order mark), but a file saved
 * by Excel on Windows, or a French-language export, can be Windows-1252: there
 * "É" is the single byte 0xC9, which UTF-8 decoding turns into U+FFFD. That
 * garbles the merchant and stops keyword rules matching (CLINIQUE MÉDICALE would
 * miss its health rule and be shown unredacted). So: valid UTF-8 is read as
 * UTF-8; anything else as Windows-1252, which maps every byte to a character.
 */
const cp1252 = new TextDecoder('windows-1252');

/** `partial`: the bytes are a prefix (sniffing), so a multi-byte character cut at the end is not an error. */
export function decodeText(bytes: Uint8Array, opts: { partial?: boolean } = {}): string {
  try {
    // A new decoder each time: a streaming decode leaves the cut character's bytes behind in it.
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: opts.partial === true });
  } catch {
    return cp1252.decode(bytes);
  }
}
