import { describe, expect, it, vi } from 'vitest';

import type { DeletedOrganizationList } from '../../../../ports/outbound/persistence/deletion/deleted-organization-list.port.js';
import { ReconcileImportSourceFences } from './reconcile-import-source-fences.use-case.js';

function organization(index: number): string {
  return `01938f6e-0000-7000-8000-${index.toString(16).padStart(12, '0')}`;
}

describe('ReconcileImportSourceFences', () => {
  it('fences every recorded deletion in its own tenant context, page after page', async () => {
    const all = Array.from({ length: 150 }, (_, index) => organization(index));
    const listDeleted = vi.fn<DeletedOrganizationList['listDeleted']>((after, limit) => {
      const start = after === null ? 0 : all.indexOf(after) + 1;
      return Promise.resolve(all.slice(start, start + limit));
    });
    const fence = vi.fn<(organizationId: string) => Promise<void>>().mockResolvedValue();
    const contexts: string[] = [];
    const useCase = new ReconcileImportSourceFences({ listDeleted }, { fence });

    await expect(
      useCase.execute({
        signal: new AbortController().signal,
        inOrganization: (organizationId, work) => {
          contexts.push(organizationId);
          return work();
        },
      }),
    ).resolves.toEqual({ organizations: 150 });
    expect(listDeleted.mock.calls).toEqual([
      [null, 100],
      [organization(99), 100],
    ]);
    expect(fence.mock.calls.map(([organizationId]) => organizationId)).toEqual(all);
    expect(contexts).toEqual(all);
  });
});
