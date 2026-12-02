import { ImportSource } from '../../../../../domain/aggregates/source/import-source.aggregate.js';
import { ImportSourceError } from '../../../../../domain/errors/source/import-source.error.js';
import { ImportSourceUnavailable } from '../../../../models/source/import-source-unavailable.model.js';
import type { ImportSourceEntry } from '../../../../models/source/import-source-entry.model.js';
import type { ImportSourceTransaction } from '../../../../models/source/import-source-transaction.model.js';
import type { ImportSourceObjects } from '../../../../ports/outbound/object-storage/source/import-source-objects.port.js';
import type { ImportSourceClock } from '../../../../ports/outbound/runtime/source/import-source-clock.port.js';
import type { ImportSourceUnitOfWork } from '../../../../ports/outbound/transactions/source/import-source-unit-of-work.port.js';
import type { SignImportSourceTransferInput } from './sign-import-source-transfer.input.js';
import type { SignImportSourceTransferOutput } from './sign-import-source-transfer.output.js';

/**
 * Signs the transfer of an import file reserved by task-service, once per upload id. A repeat of
 * the same declaration by the same uploader returns the original response with its original
 * expiry. The source counts toward no quota and creates no attachment metadata or fact.
 *
 * Signing is local and runs in the tenant transaction. The first signing and a deletion contend on
 * the same row: whichever inserts first wins, the other waits for its commit and then honors it,
 * so a deletion that arrives before the first signing leaves a tombstone that refuses it. A
 * concurrent equivalent signing replays the first response instead of answering
 * `request-in-progress`. The organization's import fence is held in shared mode, so no source is
 * signed in an organization deleted for good.
 */
export class SignImportSourceTransfer {
  // #region Constructor
  /** Binds the tenant transaction, the object signer and the clock. */
  public constructor(
    private readonly work: ImportSourceUnitOfWork,
    private readonly objects: ImportSourceObjects,
    private readonly clock: ImportSourceClock,
  ) {}
  // #endregion

  // #region Methods
  /** Signs or replays the transfer of the verified organization's source. */
  public async execute(
    input: SignImportSourceTransferInput,
  ): Promise<SignImportSourceTransferOutput> {
    input.signal?.throwIfAborted();
    // Imports stay off until the credentials can erase every file a transfer may write.
    await this.objects.verifyErasureAccess(input.signal);
    return this.work.run(input.organizationId, async (store) => {
      const existing = await store.lock(input.uploadId);
      if (existing !== null) return this.replay(store, existing, input);
      if (await store.isOrganizationFenced()) throw new ImportSourceError('upload-expired');
      const now = this.clock.now();
      ImportSource.requireSignable(input, now);
      const capability = await this.objects.sign(
        {
          organizationId: input.organizationId,
          uploadId: input.uploadId,
          contentType: input.contentType,
          sizeBytes: input.sizeBytes,
          expiresAt: input.expiresAt,
          now,
        },
        input.signal,
      );
      input.signal?.throwIfAborted();
      if (capability.uploadId.toLowerCase() !== input.uploadId.toLowerCase()) {
        throw new ImportSourceUnavailable();
      }
      const source = ImportSource.reserve(input, new Date(capability.expiresAt), now);
      if (await store.insert(source, capability)) return { capability };
      // A signing or a deletion inserted first and has committed: honor it.
      const winner = await store.lock(input.uploadId);
      if (winner === null) throw new ImportSourceUnavailable();
      return this.replay(store, winner, input);
    });
  }

  private async replay(
    store: ImportSourceTransaction,
    { source }: ImportSourceEntry,
    input: SignImportSourceTransferInput,
  ): Promise<SignImportSourceTransferOutput> {
    source.assertReplay(input);
    const capability = await store.readCapability(source);
    if (capability.uploadId.toLowerCase() !== input.uploadId.toLowerCase()) {
      throw new ImportSourceError('invalid-state');
    }
    return { capability };
  }
  // #endregion
}
