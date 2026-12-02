import type { DeletedOrganizationList } from '../../../../ports/outbound/persistence/deletion/deleted-organization-list.port.js';
import type { OrganizationImportFence } from '../../../../ports/outbound/storage/deletion/organization-import-fence.port.js';
import type { ReconcileImportSourceFencesInput } from './reconcile-import-source-fences.input.js';
import type { ReconcileImportSourceFencesOutput } from './reconcile-import-source-fences.output.js';

/** Organizations read per page. */
const PAGE_SIZE = 100;

/**
 * Confirms the import fence of every organization recorded as deleted for good, including those
 * deleted before Import sources existed or by an older replica after a rollback, so that no import
 * file is signed in them and their import objects are erased. The fence is idempotent: an existing
 * one is kept as it is.
 */
export class ReconcileImportSourceFences {
  // #region Constructor
  /** Binds the deletion records and the import fence. */
  public constructor(
    private readonly deleted: DeletedOrganizationList,
    private readonly importFence: OrganizationImportFence,
  ) {}
  // #endregion

  // #region Methods
  /** Pages through the deleted organizations and fences each one in its tenant context. */
  public async execute(
    input: ReconcileImportSourceFencesInput,
  ): Promise<ReconcileImportSourceFencesOutput> {
    let organizations = 0;
    let after: string | null = null;
    for (;;) {
      input.signal.throwIfAborted();
      const page: readonly string[] = await this.deleted.listDeleted(after, PAGE_SIZE);
      for (const organizationId of page) {
        input.signal.throwIfAborted();
        await input.inOrganization(organizationId, () => this.importFence.fence(organizationId));
        organizations += 1;
      }
      after = page.at(-1) ?? null;
      if (page.length < PAGE_SIZE) return { organizations };
    }
  }
  // #endregion
}
