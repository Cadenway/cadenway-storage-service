import { randomBytes } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { ImportSourceUnavailable } from '../../../application/ports/outbound/transactions/source/import-source-unit-of-work.port.js';
import { AesImportSourceReceiptCipher } from './aes-import-source-receipt-cipher.adapter.js';

const capability = {
  uploadId: '019a7010-4b5c-7d6e-8f7a-9b0c1d2e3f50',
  method: 'POST',
  url: 'https://files.example.test/cadenway',
  fields: { Policy: 'fixture-policy', 'X-Amz-Signature': 'fixture-signature' },
  expiresAt: '2026-11-20T14:05:00.000Z',
} as const;

describe('AesImportSourceReceiptCipher', () => {
  const current = randomBytes(32).toString('base64url');
  const previous = randomBytes(32).toString('base64url');

  it('keeps the signed fields out of the stored bytes and opens them for the same binding', () => {
    const cipher = new AesImportSourceReceiptCipher({
      activeKeyId: 'current',
      keys: [{ id: 'current', key: current }],
    });
    const sealed = cipher.seal(capability, 'atelier-nord');

    expect(sealed.ciphertext.toString('utf8')).not.toContain('fixture-signature');
    expect(cipher.open(sealed, 'atelier-nord')).toEqual(capability);
    expect(() => cipher.open(sealed, 'another-source')).toThrow(ImportSourceUnavailable);
  });

  it('opens receipts of a retained key after rotation', () => {
    const before = new AesImportSourceReceiptCipher({
      activeKeyId: 'previous',
      keys: [{ id: 'previous', key: previous }],
    });
    const after = new AesImportSourceReceiptCipher({
      activeKeyId: 'current',
      keys: [
        { id: 'current', key: current },
        { id: 'previous', key: previous },
      ],
    });

    expect(after.open(before.seal(capability, 'binding'), 'binding')).toEqual(capability);
  });
});
