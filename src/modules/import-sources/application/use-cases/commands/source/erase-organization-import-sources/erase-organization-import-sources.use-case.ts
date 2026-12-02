import type { ImportSourceObjects } from '../../../../ports/outbound/object-storage/source/import-source-objects.port.js';
import type { ImportSourceUnitOfWork } from '../../../../ports/outbound/transactions/source/import-source-unit-of-work.port.js';
import type { EraseOrganizationImportSourcesInput } from './erase-organization-import-sources.input.js';
import type { EraseOrganizationImportSourcesOutput } from './erase-organization-import-sources.output.js';

/** Sources forgotten per step. */
const RECORDS_PER_STEP = 100;

/**
 * Erases, one bounded and idempotent step at a time, every import object and source of an
 * organization deleted for good and fenced by `FenceOrganizationImportSources`: it waits for any
 * promotion that may still write a copy, erases a page of both key prefixes (every version), and
 * forgets the sources once nothing is left under them. The fence row stays.
 */
export class EraseOrganizationImportSources {
  // #region Constructor
  /** Binds the tenant transaction and the object store. */
  public constructor(
    private readonly work: ImportSourceUnitOfWork,
    private readonly objects: ImportSourceObjects,
  ) {}
  // #endregion

  // #region Methods
  /** Advances one step; `done` once nothing of the organization is left. */
  public async execute(
    input: EraseOrganizationImportSourcesInput,
  ): Promise<EraseOrganizationImportSourcesOutput> {
    input.signal.throwIfAborted();
    const { organizationId } = input;
    if (await this.work.run(organizationId, (store) => store.promotionInFlight())) {
      return { done: false };
    }
    if (!(await this.objects.eraseOrganization(organizationId, input.signal))) {
      return { done: false };
    }
    const forgotten = await this.work.run(organizationId, (store) =>
      store.forgetOrganizationSources(RECORDS_PER_STEP),
    );
    return { done: forgotten === 0 };
  }
  // #endregion
}
