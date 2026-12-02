import type { RecoveryRetry } from '../../../../models/deletion/recovery-retry.model.js';
import type { DeletedOrganizationDirectory } from '../../../../ports/outbound/organization/deletion/deleted-organization-directory.port.js';
import type { RecoveryCursor } from '../../../../ports/outbound/persistence/deletion/recovery-cursor.port.js';
import type { OrganizationDeletionClock } from '../../../../ports/outbound/runtime/deletion/organization-deletion-clock.port.js';
import type { ApplyOrganizationDeletion } from '../apply-organization-deletion/apply-organization-deletion.use-case.js';
import type { RecoverDeletedOrganizationsInput } from './recover-deleted-organizations.input.js';
import type { RecoverDeletedOrganizationsOutput } from './recover-deleted-organizations.output.js';

/** Pages a run reads at most. */
const PAGES_PER_RUN = 20;

/** Time between two full scans from the first page, in milliseconds. */
const FULL_SCAN_INTERVAL_MS = 24 * 60 * 60_000;

/** Failed tombstones kept to be tried again at most; beyond, the cursor stops before the next. */
const MAX_RETRIES = 100;

type Counts = {
  -readonly [Key in keyof Omit<RecoverDeletedOrganizationsOutput, 'contended'>]: number;
};

/**
 * Recovers the deletions the event consumer missed from `GET /internal/v1/deleted-organizations`
 * of organization-service, under a single leased cursor: each tombstone is applied as its
 * `organization.deleted.v1` would be, in the tenant context of its organization, and the cursor is
 * saved after each page. The last page is read again by the next run (only a `nextCursor` of
 * `null` ends the tombstones known at the time of the read, and a page always starts after the
 * cursor of the previous one), so a deletion committed later is found. A cursor the export no
 * longer accepts starts the scan over; applying a tombstone again changes nothing.
 *
 * A tombstone whose application fails never holds the others back: it is kept with the cursor
 * (at most 100) and tried again at the start of each run, every ten minutes, and the page goes on.
 * The cursor moves past a page only once each of its tombstones is applied or kept; when the list
 * is full, the run stops before the failed tombstone and the next run reads its page again.
 *
 * Besides, once a day a full scan reads the export again from the first page, over as many runs as
 * it takes. The erasure of a recorded deletion does not depend on the export: its own job resumes
 * it.
 */
export class RecoverDeletedOrganizations {
  // #region Constructor
  /** Binds the cursor, the export, the deletion operation and the clock of the full scans. */
  public constructor(
    private readonly cursor: RecoveryCursor,
    private readonly directory: DeletedOrganizationDirectory,
    private readonly apply: Pick<ApplyOrganizationDeletion, 'execute'>,
    private readonly clock: OrganizationDeletionClock,
  ) {}
  // #endregion

  // #region Methods
  /** Tries the kept tombstones again, then reads the pages after the saved cursor. */
  public async execute(
    input: RecoverDeletedOrganizationsInput,
  ): Promise<RecoverDeletedOrganizationsOutput> {
    const lease = await this.cursor.acquire();
    if (lease === null) return { pages: 0, recovered: 0, failed: 0, contended: true };
    const counts: Counts = { pages: 0, recovered: 0, failed: 0 };
    let cursor = lease.cursor;
    let scanning = lease.fullScanStartedAt !== null;
    let retries: RecoveryRetry[] = [];
    try {
      for (const retry of lease.retries) {
        if (!(await this.applyOne(retry, input, counts))) retries.push(retry);
      }
      if (
        retries.length !== lease.retries.length &&
        !(await this.cursor.save(lease.id, cursor, retries))
      ) {
        return { ...counts, contended: false };
      }
      const now = this.clock.now();
      if (
        !scanning &&
        (lease.lastFullScanAt === null ||
          now.getTime() - lease.lastFullScanAt.getTime() >= FULL_SCAN_INTERVAL_MS)
      ) {
        if (!(await this.cursor.startFullScan(lease.id, now)))
          return { ...counts, contended: false };
        cursor = null;
        scanning = true;
      }
      while (counts.pages < PAGES_PER_RUN) {
        input.signal.throwIfAborted();
        const page = await this.directory.list(cursor, input.signal);
        if (page.kind === 'invalid-cursor') {
          if (cursor === null || !(await this.cursor.startFullScan(lease.id, this.clock.now()))) {
            break;
          }
          cursor = null;
          scanning = true;
          continue;
        }
        counts.pages += 1;
        let blocked = false;
        const kept = [...retries];
        for (const tombstone of page.items) {
          if (await this.applyOne(tombstone, input, counts)) continue;
          if (kept.some(({ organizationId }) => organizationId === tombstone.organizationId))
            continue;
          if (kept.length >= MAX_RETRIES) {
            blocked = true;
            break;
          }
          kept.push(tombstone);
        }
        retries = kept;
        // A blocked page keeps its cursor: the next run reads it again.
        const next = blocked || page.nextCursor === null ? cursor : page.nextCursor;
        if (!(await this.cursor.save(lease.id, next, retries))) break;
        if (blocked) break;
        if (page.nextCursor === null) {
          if (scanning) await this.cursor.completeFullScan(lease.id);
          break;
        }
        cursor = page.nextCursor;
      }
    } finally {
      await this.cursor.release(lease.id).catch(() => undefined);
    }
    return { ...counts, contended: false };
  }

  /** Applies one tombstone in its organization; `false` when it failed for another reason. */
  private async applyOne(
    { organizationId, deletedAt }: RecoveryRetry,
    input: RecoverDeletedOrganizationsInput,
    counts: Counts,
  ): Promise<boolean> {
    input.signal.throwIfAborted();
    try {
      const { applied } = await input.inOrganization(organizationId, () =>
        this.apply.execute({ organizationId, deletionSequence: null, deletedAt }),
      );
      if (applied) counts.recovered += 1;
      return true;
    } catch (error) {
      if (input.signal.aborted) throw error;
      counts.failed += 1;
      return false;
    }
  }
  // #endregion
}
