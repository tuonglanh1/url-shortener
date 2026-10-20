import { randomBytes } from 'crypto';

const ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
// 62^11 ≈ 5.2e19 (~65.5 bits): random guessing finds ~1.9e-12 links per attempt at 1e8 links (design doc §2)
export const SHORT_ID_LENGTH = 11;
export const SHORT_ID_PATTERN = /^[0-9A-Za-z]{11}$/;

export function generateShortId(length = SHORT_ID_LENGTH): string {
  let id = '';
  while (id.length < length) {
    // CSPRNG, not Math.random(): ids are the only access control on a shared submission.
    // 2x bytes covers the ~3% rejected below, so one batch almost always suffices.
    for (const byte of randomBytes(length * 2)) {
      // Rejection sampling: drop bytes >= 248 (= 62 * 4) to avoid modulo bias
      if (byte >= 248) continue;
      id += ALPHABET[byte % 62];
      if (id.length === length) break;
    }
  }
  return id;
}
