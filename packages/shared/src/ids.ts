const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"; // Crockford base32
const PREFIX = /^[a-z]{2,4}$/;

/**
 * A sortable, unguessable id: a short type prefix, then 10 characters of
 * millisecond time and 16 of randomness (80 bits), e.g. "qt_01JF6Z3K8M4R...".
 * Sorting ids of one type sorts them by creation.
 */
export function newId(prefix: string, now: number = Date.now()): string {
  if (!PREFIX.test(prefix)) throw new Error(`id prefix must be 2 to 4 lowercase letters, got ${prefix}`);
  let time = "";
  let t = now;
  for (let i = 0; i < 10; i++) {
    time = ALPHABET.charAt(t % 32) + time;
    t = Math.floor(t / 32);
  }
  const bytes = crypto.getRandomValues(new Uint8Array(10));
  let bits = 0n;
  for (const byte of bytes) bits = (bits << 8n) | BigInt(byte);
  let random = "";
  for (let i = 0; i < 16; i++) {
    random = ALPHABET.charAt(Number(bits & 31n)) + random;
    bits >>= 5n;
  }
  return `${prefix}_${time}${random}`;
}

/** True when `id` has the given prefix and the shape newId produces. */
export function isId(prefix: string, id: string): boolean {
  return new RegExp(`^${prefix}_[0-9A-HJKMNP-TV-Z]{26}$`).test(id);
}
