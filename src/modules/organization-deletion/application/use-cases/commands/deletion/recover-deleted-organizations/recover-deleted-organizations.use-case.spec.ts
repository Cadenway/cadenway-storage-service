import { describe, expect, it, vi } from 'vitest';

import type { DeletedOrganizationPage } from '../../../../models/deletion/deleted-organization-page.model.js';
import type { RecoveryLease } from '../../../../models/deletion/recovery-lease.model.js';
import type { DeletedOrganizationDirectory } from '../../../../ports/outbound/organization/deletion/deleted-organization-directory.port.js';
import type { RecoveryCursor } from '../../../../ports/outbound/persistence/deletion/recovery-cursor.port.js';
import type { ApplyOrganizationDeletion } from '../apply-organization-deletion/apply-organization-deletion.use-case.js';
import { RecoverDeletedOrganizations } from './recover-deleted-organizations.use-case.js';

const atelierNord = '019a5f3c-8d2e-7c4a-9b1f-3e5d7a9c1b2f';
const studioPivot = '019a5f40-2b6d-7e1a-8c3f-5d7e9a1b3c50';
const deletedAt = new Date('2026-11-20T03:00:00Z');
const now = new Date('2026-12-02T10:00:00Z');
const clock = { now: () => now };
/** A full scan completed an hour ago: the next one is not due. */
const recentScan = new Date(now.getTime() - 60 * 60_000);

/** A cursor that records every write, in order. */
function cursor(lease: Partial<Omit<RecoveryLease, 'id'>> | null) {
  const writes: string[] = [];
  const release = vi.fn(() => Promise.resolve());
  const port: RecoveryCursor = {
    acquire: () =>
      Promise.resolve(
        lease === null
          ? null
          : {
              id: 'lease',
              cursor: null,
              fullScanStartedAt: null,
              lastFullScanAt: recentScan,
              retries: [],
              ...lease,
            },
      ),
    save: (_lease, next, retries) => {
      writes.push(
        `save:${String(next)}` +
          (retries.length > 0
            ? `+${retries.map(({ organizationId }) => organizationId).join(',')}`
            : ''),
      );
      return Promise.resolve(true);
    },
    startFullScan: (_lease, startedAt) => {
      writes.push(`start:${startedAt.toISOString()}`);
      return Promise.resolve(true);
    },
    completeFullScan: () => {
      writes.push('complete');
      return Promise.resolve(true);
    },
    release,
  };
  return { port, writes, release };
}

function page(
  organizationIds: readonly string[],
  nextCursor: string | null,
): DeletedOrganizationPage {
  return {
    kind: 'page',
    items: organizationIds.map((organizationId) => ({ organizationId, deletedAt })),
    nextCursor,
  };
}

function recover(
  port: RecoveryCursor,
  list: DeletedOrganizationDirectory['list'],
  apply: ApplyOrganizationDeletion['execute'] = vi.fn().mockResolvedValue({ applied: false }),
) {
  return new RecoverDeletedOrganizations(port, { list }, { execute: apply }, clock);
}

const input = {
  signal: new AbortController().signal,
  inOrganization: <T>(_organizationId: string, work: () => Promise<T>): Promise<T> => work(),
};

describe('RecoverDeletedOrganizations', () => {
  it('applies each tombstone in its organization and saves the cursor after each page', async () => {
    const { port, writes, release } = cursor({ cursor: 'saved-cursor' });
    const list = vi
      .fn<DeletedOrganizationDirectory['list']>()
      .mockResolvedValueOnce(page([atelierNord], 'page-2'))
      .mockResolvedValueOnce(page([studioPivot], null));
    const contexts: string[] = [];
    const apply = vi
      .fn<ApplyOrganizationDeletion['execute']>()
      .mockResolvedValueOnce({ applied: true })
      .mockResolvedValueOnce({ applied: false });

    const outcome = await recover(port, list, apply).execute({
      ...input,
      inOrganization: (organizationId, work) => {
        contexts.push(organizationId);
        return work();
      },
    });

    expect(outcome).toEqual({ pages: 2, recovered: 1, failed: 0, contended: false });
    expect(list.mock.calls.map(([start]) => start)).toEqual(['saved-cursor', 'page-2']);
    expect(contexts).toEqual([atelierNord, studioPivot]);
    expect(apply).toHaveBeenCalledWith({
      organizationId: atelierNord,
      deletionSequence: null,
      deletedAt,
    });
    // The last page is read again by the next run, from the cursor saved before it.
    expect(writes).toEqual(['save:page-2', 'save:page-2']);
    expect(release).toHaveBeenCalledWith('lease');
  });

  it('starts a full scan from the first page once a day and records it at its end', async () => {
    const { port, writes } = cursor({
      cursor: 'saved-cursor',
      lastFullScanAt: new Date(now.getTime() - 24 * 60 * 60_000),
    });
    const list = vi
      .fn<DeletedOrganizationDirectory['list']>()
      .mockResolvedValueOnce(page([atelierNord], 'page-2'))
      .mockResolvedValueOnce(page([studioPivot], null));

    await recover(port, list).execute(input);

    expect(list.mock.calls.map(([start]) => start)).toEqual([null, 'page-2']);
    expect(writes).toEqual([
      `start:${now.toISOString()}`,
      'save:page-2',
      'save:page-2',
      'complete',
    ]);
  });

  it('runs the first full scan and resumes an unfinished one without starting it over', async () => {
    const first = cursor({ lastFullScanAt: null });
    const list = vi.fn<DeletedOrganizationDirectory['list']>().mockResolvedValue(page([], null));
    await recover(first.port, list).execute(input);
    expect(first.writes).toEqual([`start:${now.toISOString()}`, 'save:null', 'complete']);

    const resumed = cursor({
      cursor: 'page-7',
      fullScanStartedAt: new Date(now.getTime() - 30 * 60 * 60_000),
      lastFullScanAt: new Date(now.getTime() - 60 * 60 * 60_000),
    });
    list.mockClear();
    await recover(resumed.port, list).execute(input);
    expect(list.mock.calls.map(([start]) => start)).toEqual(['page-7']);
    expect(resumed.writes).toEqual(['save:page-7', 'complete']);
  });

  it('starts the scan over when the export refuses the saved cursor', async () => {
    const { port, writes } = cursor({ cursor: 'rotated-cursor' });
    const list = vi
      .fn<DeletedOrganizationDirectory['list']>()
      .mockResolvedValueOnce({ kind: 'invalid-cursor' })
      .mockResolvedValueOnce(page([], null));

    await recover(port, list).execute(input);

    expect(writes).toEqual([`start:${now.toISOString()}`, 'save:null', 'complete']);
    expect(list.mock.calls.map(([start]) => start)).toEqual(['rotated-cursor', null]);
  });

  it('does nothing while another worker holds the cursor', async () => {
    const { port } = cursor(null);
    const list = vi.fn<DeletedOrganizationDirectory['list']>();

    const outcome = await recover(port, list).execute(input);

    expect(outcome).toEqual({ pages: 0, recovered: 0, failed: 0, contended: true });
    expect(list).not.toHaveBeenCalled();
  });

  it('keeps the cursor and releases it when the export fails', async () => {
    const { port, writes, release } = cursor({ cursor: 'saved-cursor' });
    const list = vi
      .fn<DeletedOrganizationDirectory['list']>()
      .mockRejectedValue(new Error('organization-service is unavailable.'));

    await expect(recover(port, list).execute(input)).rejects.toThrow('unavailable');
    expect(writes).toEqual([]);
    expect(release).toHaveBeenCalledWith('lease');
  });

  it('keeps a failing tombstone for a retry and goes on with the page and the next ones', async () => {
    const { port, writes } = cursor({ cursor: 'saved-cursor' });
    const list = vi
      .fn<DeletedOrganizationDirectory['list']>()
      .mockResolvedValueOnce(page([atelierNord, studioPivot], 'page-2'))
      .mockResolvedValueOnce(page([], null));
    const apply = vi.fn<ApplyOrganizationDeletion['execute']>(({ organizationId }) =>
      organizationId === atelierNord
        ? Promise.reject(new Error('The database is unavailable.'))
        : Promise.resolve({ applied: true }),
    );

    await expect(recover(port, list, apply).execute(input)).resolves.toEqual({
      pages: 2,
      recovered: 1,
      failed: 1,
      contended: false,
    });
    expect(apply).toHaveBeenCalledTimes(2);
    expect(writes).toEqual([`save:page-2+${atelierNord}`, `save:page-2+${atelierNord}`]);
  });

  it('tries the kept tombstones again first and forgets those it applies', async () => {
    const { port, writes } = cursor({
      cursor: 'page-2',
      retries: [{ organizationId: atelierNord, deletedAt }],
    });
    const list = vi.fn<DeletedOrganizationDirectory['list']>().mockResolvedValue(page([], null));
    const apply = vi
      .fn<ApplyOrganizationDeletion['execute']>()
      .mockResolvedValue({ applied: true });

    await expect(recover(port, list, apply).execute(input)).resolves.toMatchObject({
      recovered: 1,
      failed: 0,
    });
    expect(apply).toHaveBeenCalledWith({
      organizationId: atelierNord,
      deletionSequence: null,
      deletedAt,
    });
    expect(writes).toEqual(['save:page-2', 'save:page-2']);
  });

  it('stops before a failing tombstone once 100 are kept, without moving the cursor past it', async () => {
    const kept = Array.from({ length: 100 }, (_, index) => ({
      organizationId: `019a5f3c-8d2e-7c4a-9b1f-${String(index).padStart(12, '0')}`,
      deletedAt,
    }));
    const { port, writes } = cursor({ cursor: 'page-3', retries: kept });
    const list = vi
      .fn<DeletedOrganizationDirectory['list']>()
      .mockResolvedValueOnce(page([atelierNord, studioPivot], 'page-4'));
    const apply = vi
      .fn<ApplyOrganizationDeletion['execute']>()
      .mockRejectedValue(new Error('The database is unavailable.'));

    await recover(port, list, apply).execute(input);

    // The 100 kept fail again, then the page stops at its first failure: Studio Pivot waits.
    expect(apply).toHaveBeenCalledTimes(101);
    expect(list).toHaveBeenCalledTimes(1);
    expect(writes).toHaveLength(1);
    expect(writes[0]?.startsWith('save:page-3+')).toBe(true);
  });
});
