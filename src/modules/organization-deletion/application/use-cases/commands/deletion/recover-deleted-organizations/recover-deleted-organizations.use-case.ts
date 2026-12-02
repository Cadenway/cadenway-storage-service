import type { RecoveryCursor } from '../../../../ports/outbound/persistence/deletion/recovery-cursor.port.js';
import type { DeletedOrganizationDirectory } from '../../../../ports/outbound/organization/deletion/deleted-organization-directory.port.js';
import type { ApplyOrganizationDeletion } from '../apply-organization-deletion/apply-organization-deletion.use-case.js';
import type { RecoverDeletedOrganizationsInput } from './recover-deleted-organizations.input.js';
import type { RecoverDeletedOrganizationsOutput } from './recover-deleted-organizations.output.js';

/** Pages a run reads at most. */
const PAGES_PER_RUN = 20;

/**
 * Recovers the deletions the event consumer missed from `GET /internal/v1/deleted-organizations`
 * of organization-service, under a single leased cursor: each tombstone is applied as its
 * `organization.deleted.v1` would be, in the tenant context of its organization, and the cursor is
 * saved after each page. The last page is read again by the next run (only a `nextCursor` of
 * `null` ends the tombstones known at the time of the read, and a page always starts after the
 * cursor of the previous one), so a deletion committed later is found. A cursor the export no
 * longer accepts starts the scan over; applying a tombstone again changes nothing.
 */
export class RecoverDeletedOrganizations {
  // #region Constructor
  /** Binds the cursor, the export and the deletion operation. */
  public constructor(
    private readonly cursor: RecoveryCursor,
    private readonly directory: DeletedOrganizationDirectory,
    private readonly apply: Pick<ApplyOrganizationDeletion, 'execute'>,
  ) {}
  // #endregion

  // #region Methods
  /** Reads the pages after the saved cursor and applies their tombstones. */
  public async execute(
    input: RecoverDeletedOrganizationsInput,
  ): Promise<RecoverDeletedOrganizationsOutput> {
    const lease = await this.cursor.acquire();
    if (lease === null) return { pages: 0, recovered: 0, contended: true };
    let pages = 0;
    let recovered = 0;
    let cursor = lease.cursor;
    try {
      while (pages < PAGES_PER_RUN) {
        input.signal.throwIfAborted();
        const page = await this.directory.list(cursor, input.signal);
        if (page.kind === 'invalid-cursor') {
          if (cursor === null || !(await this.cursor.save(lease.id, null))) break;
          cursor = null;
          continue;
        }
        pages += 1;
        for (const { organizationId, deletedAt } of page.items) {
          input.signal.throwIfAborted();
          const { applied } = await input.inOrganization(organizationId, () =>
            this.apply.execute({ organizationId, deletionSequence: null, deletedAt }),
          );
          if (applied) recovered += 1;
        }
        if (page.nextCursor === null) break;
        cursor = page.nextCursor;
        if (!(await this.cursor.save(lease.id, cursor))) break;
      }
    } finally {
      await this.cursor.release(lease.id).catch(() => undefined);
    }
    return { pages, recovered, contended: false };
  }
  // #endregion
}
