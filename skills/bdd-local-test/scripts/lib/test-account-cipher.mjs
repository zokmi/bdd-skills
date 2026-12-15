import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { text } from 'node:stream/consumers';
import { isCliEntry } from './cli-entry.mjs';

// Binary format: 12-byte nonce, 16-byte authentication tag, ciphertext.
export function transform(operation, target, key, input) {
  const aad = Buffer.from('bdd-aes256gcm-v1:' + target);
  if (operation === 'seal') {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    cipher.setAAD(aad);
    const ciphertext = Buffer.concat([cipher.update(input), cipher.final()]);
    return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]);
  }
  if (operation !== 'open' || input.length <= 28) throw new Error('Invalid envelope');
  const decipher = createDecipheriv('aes-256-gcm', key, input.subarray(0, 12), { authTagLength: 16 });
  decipher.setAAD(aad);
  decipher.setAuthTag(input.subarray(12, 28));
  const plaintext = decipher.update(input.subarray(28));
  try {
    return Buffer.concat([plaintext, decipher.final()]);
  } finally {
    plaintext.fill(0);
  }
}

if (isCliEntry(import.meta)) {
  let key, input, output;
  try {
    // A redirected Windows pipe may not have its first chunk available at startup.
    const [operation, target, secret, payload] = (await text(process.stdin)).trim().split(':');
    key = Buffer.from(secret, 'base64');
    input = Buffer.from(payload, 'base64');
    output = transform(operation, target, key, input);
    process.stdout.write(output.toString('base64'));
  } catch {
    process.exitCode = 1;
  } finally {
    for (const buffer of [key, input, output]) buffer?.fill(0);
  }
}
