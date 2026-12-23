import crypto from 'node:crypto';

/** Time-based one-time passwords (RFC 6238) with the settings every authenticator app supports. */
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const PERIOD_SECONDS = 30;
const DIGITS = 6;
/** Steps accepted before and after the current one, for phones with the clock slightly off. */
const TOLERANCE = 1;

export function base32Encode(data: Buffer): string {
  let bits = '';
  for (const byte of data) bits += byte.toString(2).padStart(8, '0');
  return (bits.match(/.{1,5}/g) ?? []).map((chunk) => ALPHABET[parseInt(chunk.padEnd(5, '0'), 2)]).join('');
}

function base32Decode(text: string): Buffer {
  let bits = '';
  for (const char of text) bits += ALPHABET.indexOf(char).toString(2).padStart(5, '0');
  return Buffer.from((bits.match(/.{8}/g) ?? []).map((byte) => parseInt(byte, 2)));
}

export const generateTotpSecret = (): string => base32Encode(crypto.randomBytes(20));

export const currentStep = (now = Date.now()): number => Math.floor(now / 1000 / PERIOD_SECONDS);

export function totpCode(secret: string, step: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const digest = crypto.createHmac('sha1', base32Decode(secret)).update(counter).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const number = (digest.readUInt32BE(offset) & 0x7fffffff) % 10 ** DIGITS;
  return String(number).padStart(DIGITS, '0');
}

/** Step the code belongs to, or null when it is wrong or expired. */
export function matchTotpStep(secret: string, code: string, now = Date.now()): number | null {
  const given = Buffer.from(code);
  const step = currentStep(now);
  let matched: number | null = null;
  for (let candidate = step - TOLERANCE; candidate <= step + TOLERANCE; candidate += 1) {
    const expected = Buffer.from(totpCode(secret, candidate));
    if (given.length === expected.length && crypto.timingSafeEqual(given, expected)) matched = candidate;
  }
  return matched;
}

export function otpauthUrl(secret: string, account: string, issuer: string): string {
  const params = new URLSearchParams({ secret, issuer, algorithm: 'SHA1', digits: String(DIGITS), period: String(PERIOD_SECONDS) });
  return `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(account)}?${params}`;
}
