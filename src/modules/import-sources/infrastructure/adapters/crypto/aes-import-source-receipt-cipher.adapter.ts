import { createCipheriv, createDecipheriv, createSecretKey, randomBytes } from 'node:crypto';
import type { KeyObject } from 'node:crypto';

import { z } from 'zod';

import type { UploadReceiptKeyring } from '../../../../../config/upload-receipt-keyring.js';
import type { ImportSourceCapability } from '../../../application/models/source/import-source-capability.model.js';
import { ImportSourceUnavailable } from '../../../application/ports/outbound/transactions/source/import-source-unit-of-work.port.js';

/** Encrypted signed response, as stored next to its source. */
export interface SealedImportSourceReceipt {
  // #region Properties
  /** Selects the retained decryption key. */
  readonly keyId: string;

  /** AES-GCM nonce, encrypted response and authentication tag. */
  readonly nonce: Buffer;
  readonly ciphertext: Buffer;
  readonly authTag: Buffer;
  // #endregion
}

const nonceBytes = 12;
const authTagBytes = 16;
const capability = z.strictObject({
  uploadId: z.uuid(),
  method: z.literal('POST'),
  url: z.url({ protocol: /^https?$/u }),
  fields: z.record(z.string(), z.string()),
  expiresAt: z.iso.datetime(),
});

function associatedData(keyId: string, binding: string): Buffer {
  return Buffer.from(JSON.stringify(['import-source-receipt-v1', keyId, binding]));
}

/**
 * Seals the signed transfer of an import source with the service's upload receipt keyring, bound
 * to the source's organization, upload id and declaration, so that a stored response can neither be
 * read from the database nor replayed for another source.
 */
export class AesImportSourceReceiptCipher {
  // #region Properties
  /** Selects the encryption key and retains previous keys for replay. */
  private readonly activeKeyId: string;
  private readonly keys: ReadonlyMap<string, KeyObject>;
  // #endregion

  // #region Constructor
  /** Loads the validated keyring into key objects; key material is never persisted. */
  public constructor({ activeKeyId, keys }: UploadReceiptKeyring) {
    this.activeKeyId = activeKeyId;
    this.keys = new Map(
      keys.map(({ id, key }) => [id, createSecretKey(Buffer.from(key, 'base64url'))]),
    );
  }
  // #endregion

  // #region Methods
  /** Encrypts the response with a fresh nonce and its binding. */
  public seal(response: ImportSourceCapability, binding: string): SealedImportSourceReceipt {
    const keyId = this.activeKeyId;
    const key = this.keys.get(keyId);
    if (key === undefined) throw new ImportSourceUnavailable();
    const nonce = randomBytes(nonceBytes);
    const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: authTagBytes });
    cipher.setAAD(associatedData(keyId, binding));
    const ciphertext = Buffer.concat([
      cipher.update(JSON.stringify(response), 'utf8'),
      cipher.final(),
    ]);
    return { keyId, nonce, ciphertext, authTag: cipher.getAuthTag() };
  }

  /** Returns only an authenticated response for the same binding. */
  public open(sealed: SealedImportSourceReceipt, binding: string): ImportSourceCapability {
    const key = this.keys.get(sealed.keyId);
    if (
      key === undefined ||
      sealed.nonce.length !== nonceBytes ||
      sealed.authTag.length !== authTagBytes
    ) {
      throw new ImportSourceUnavailable();
    }
    try {
      const decipher = createDecipheriv('aes-256-gcm', key, sealed.nonce, {
        authTagLength: authTagBytes,
      });
      decipher.setAAD(associatedData(sealed.keyId, binding));
      decipher.setAuthTag(sealed.authTag);
      const plaintext = Buffer.concat([decipher.update(sealed.ciphertext), decipher.final()]);
      return capability.parse(JSON.parse(plaintext.toString('utf8')));
    } catch {
      throw new ImportSourceUnavailable();
    }
  }
  // #endregion
}
