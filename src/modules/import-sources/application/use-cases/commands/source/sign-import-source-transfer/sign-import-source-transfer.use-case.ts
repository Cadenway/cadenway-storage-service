import { ImportSource } from '../../../../../domain/aggregates/source/import-source.aggregate.js';
import { ImportSourceError } from '../../../../../domain/errors/source/import-source.error.js';
import { ImportSourceUnavailable } from '../../../../models/source/import-source-unavailable.model.js';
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
 * Signing is local and runs under the source's row lock, so concurrent equivalent requests wait
 * for the first one and replay its response instead of answering `request-in-progress`.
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
    return this.work.run(input.organizationId, async (store) => {
      const replay = await this.replay(store, input);
      if (replay !== null) return replay;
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
      // Another transaction inserted the source first and has committed: replay its response.
      const winner = await this.replay(store, input);
      if (winner === null) throw new ImportSourceUnavailable();
      return winner;
    });
  }

  private async replay(
    store: ImportSourceTransaction,
    input: SignImportSourceTransferInput,
  ): Promise<SignImportSourceTransferOutput | null> {
    const source = await store.lock(input.uploadId);
    if (source === null) return null;
    source.assertReplay(input);
    const capability = await store.readCapability(source);
    if (capability.uploadId.toLowerCase() !== input.uploadId.toLowerCase()) {
      throw new ImportSourceError('invalid-state');
    }
    return { capability };
  }
  // #endregion
}
