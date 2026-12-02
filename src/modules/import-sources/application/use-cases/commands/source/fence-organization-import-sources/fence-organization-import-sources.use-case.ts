import { IMPORT_SOURCE_ORGANIZATION_ERASURE_DELAY_MS } from '../../../../../domain/policies/source/import-source-file.policy.js';
import type { ImportSourceClock } from '../../../../ports/outbound/runtime/source/import-source-clock.port.js';
import type { ImportSourceUnitOfWork } from '../../../../ports/outbound/transactions/source/import-source-unit-of-work.port.js';
import type { FenceOrganizationImportSourcesInput } from './fence-organization-import-sources.input.js';
import type { FenceOrganizationImportSourcesOutput } from './fence-organization-import-sources.output.js';

/**
 * Fences the import sources of an organization deleted for good, in the caller's tenant
 * transaction: no source is signed any more, reads refuse every source, and the cleanup job erases
 * the organization's import objects ten minutes later, once every transfer and promotion admitted
 * before has ended. Organization deletion calls it in the transaction that records the deletion,
 * and again at start-up for every deletion recorded before; an existing fence is kept.
 */
export class FenceOrganizationImportSources {
  // #region Constructor
  /** Binds the tenant transaction and the clock. */
  public constructor(
    private readonly work: ImportSourceUnitOfWork,
    private readonly clock: ImportSourceClock,
  ) {}
  // #endregion

  // #region Methods
  /** Fences the organization; idempotent. */
  public async execute(
    input: FenceOrganizationImportSourcesInput,
  ): Promise<FenceOrganizationImportSourcesOutput> {
    const now = this.clock.now();
    const eraseAfter = new Date(now.getTime() + IMPORT_SOURCE_ORGANIZATION_ERASURE_DELAY_MS);
    await this.work.run(input.organizationId, (store) => store.fenceOrganization(now, eraseAfter));
    return undefined;
  }
  // #endregion
}
