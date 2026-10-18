import { randomBytes } from 'crypto';

const ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
export const SHORT_ID_LENGTH = 11;
export const SHORT_ID_PATTERN = /^[0-9A-Za-z]{11}$/;

export function generateShortId(length = SHORT_ID_LENGTH): string {
  let id = '';
  while (id.length < length) {
    for (const byte of randomBytes(length * 2)) {
      // Rejection sampling: drop bytes >= 248 (= 62 * 4) to avoid modulo bias
      if (byte >= 248) continue;
      id += ALPHABET[byte % 62];
      if (id.length === length) break;
    }
  }
  return id;
}
