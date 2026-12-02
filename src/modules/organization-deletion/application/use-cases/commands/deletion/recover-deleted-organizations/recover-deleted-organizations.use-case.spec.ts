import { describe, expect, it, vi } from 'vitest';

import type { DeletedOrganizationPage } from '../../../../models/deletion/deleted-organization-page.model.js';
import type { RecoveryCursor } from '../../../../ports/outbound/persistence/deletion/recovery-cursor.port.js';
import { RecoverDeletedOrganizations } from './recover-deleted-organizations.use-case.js';

const atelierNord = '019a5f3c-8d2e-7c4a-9b1f-3e5d7a9c1b2f';
const studioPivot = '019a5f40-2b6d-7e1a-8c3f-5d7e9a1b3c50';
const deletedAt = new Date('2026-11-20T03:00:00Z');

function cursor(start: string | null, held = true) {
  const saved: (string | null)[] = [];
  const release = vi.fn(() => Promise.resolve());
  const port: RecoveryCursor = {
    acquire: () => Promise.resolve(held ? { id: 'lease', cursor: start } : null),
    save: (_lease, next) => {
      saved.push(next);
      return Promise.resolve(true);
    },
    release,
  };
  return { port, saved, release };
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

describe('RecoverDeletedOrganizations', () => {
  it('applies each tombstone in its organization and saves the cursor after each page', async () => {
    const { port, saved, release } = cursor('saved-cursor');
    const list = vi
      .fn()
      .mockResolvedValueOnce(page([atelierNord], 'page-2'))
      .mockResolvedValueOnce(page([studioPivot], null));
    const contexts: string[] = [];
    const apply = vi
      .fn()
      .mockResolvedValueOnce({ applied: true })
      .mockResolvedValueOnce({ applied: false });

    const outcome = await new RecoverDeletedOrganizations(
      port,
      { list },
      { execute: apply },
    ).execute({
      signal: new AbortController().signal,
      inOrganization: (organizationId, work) => {
        contexts.push(organizationId);
        return work();
      },
    });

    expect(outcome).toEqual({ pages: 2, recovered: 1, contended: false });
    expect(list.mock.calls.map(([start]: unknown[]) => start)).toEqual(['saved-cursor', 'page-2']);
    expect(contexts).toEqual([atelierNord, studioPivot]);
    expect(apply).toHaveBeenCalledWith({
      organizationId: atelierNord,
      deletionSequence: null,
      deletedAt,
    });
    // The last page is read again by the next run, from the cursor saved before it.
    expect(saved).toEqual(['page-2']);
    expect(release).toHaveBeenCalledWith('lease');
  });

  it('starts the scan over when the export refuses the saved cursor', async () => {
    const { port, saved } = cursor('rotated-cursor');
    const list = vi
      .fn()
      .mockResolvedValueOnce({ kind: 'invalid-cursor' })
      .mockResolvedValueOnce(page([], null));

    await new RecoverDeletedOrganizations(port, { list }, { execute: vi.fn() }).execute({
      signal: new AbortController().signal,
      inOrganization: (_organizationId, work) => work(),
    });

    expect(saved).toEqual([null]);
    expect(list.mock.calls.map(([start]: unknown[]) => start)).toEqual(['rotated-cursor', null]);
  });

  it('does nothing while another worker holds the cursor', async () => {
    const { port } = cursor(null, false);
    const list = vi.fn();

    const outcome = await new RecoverDeletedOrganizations(
      port,
      { list },
      { execute: vi.fn() },
    ).execute({ signal: new AbortController().signal, inOrganization: (_id, work) => work() });

    expect(outcome).toEqual({ pages: 0, recovered: 0, contended: true });
    expect(list).not.toHaveBeenCalled();
  });

  it('keeps the cursor and releases it when the export fails', async () => {
    const { port, saved, release } = cursor('saved-cursor');
    const list = vi.fn().mockRejectedValue(new Error('organization-service is unavailable.'));

    await expect(
      new RecoverDeletedOrganizations(port, { list }, { execute: vi.fn() }).execute({
        signal: new AbortController().signal,
        inOrganization: (_id, work) => work(),
      }),
    ).rejects.toThrow('unavailable');
    expect(saved).toEqual([]);
    expect(release).toHaveBeenCalledWith('lease');
  });
});
