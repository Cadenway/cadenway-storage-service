import { describe, expect, it, vi } from 'vitest';

import {
  ERASURE_DELAY_MS,
  OrganizationDeletion,
} from '../../../../../domain/aggregates/deletion/organization-deletion.aggregate.js';
import type { OrganizationDeletionTransaction } from '../../../../models/deletion/organization-deletion-transaction.model.js';
import { ApplyOrganizationDeletion } from './apply-organization-deletion.use-case.js';

const atelierNord = '019a5f3c-8d2e-7c4a-9b1f-3e5d7a9c1b2f';
const deletedAt = new Date('2027-01-01T10:00:05Z');
const now = new Date('2027-01-01T10:00:07Z');

function fixture(current: OrganizationDeletion | null) {
  const state = { current };
  const order: string[] = [];
  const transaction: OrganizationDeletionTransaction = {
    lock: () => Promise.resolve(state.current),
    save: (deletion) => {
      order.push('save');
      state.current = deletion;
      return Promise.resolve();
    },
  };
  const fence = vi.fn((organizationId: string) => {
    order.push(`fence:${organizationId}`);
    return Promise.resolve();
  });
  const apply = new ApplyOrganizationDeletion(
    { run: (_organizationId, work) => work(transaction) },
    { fence },
    { now: () => now },
  );
  return { state, order, fence, apply };
}

describe('ApplyOrganizationDeletion', () => {
  it('records the tombstone and fences the data together, once', async () => {
    const { state, order, fence, apply } = fixture(
      OrganizationDeletion.observe(atelierNord, 'scheduled', 1),
    );

    await expect(
      apply.execute({ organizationId: atelierNord, deletionSequence: 2, deletedAt }),
    ).resolves.toEqual({ applied: true });
    await expect(
      apply.execute({ organizationId: atelierNord, deletionSequence: null, deletedAt }),
    ).resolves.toEqual({ applied: false });

    expect(order).toEqual(['save', `fence:${atelierNord}`]);
    expect(fence).toHaveBeenCalledTimes(1);
    expect(state.current?.snapshot).toMatchObject({
      status: 'deleted',
      deletionSequence: 2,
      deletedAt,
      eraseAfter: new Date(now.getTime() + ERASURE_DELAY_MS),
    });
  });

  it('applies a deletion discovered before any other event of the organization', async () => {
    const { state, apply } = fixture(null);

    await apply.execute({ organizationId: atelierNord, deletionSequence: null, deletedAt });

    expect(state.current?.snapshot).toMatchObject({ status: 'deleted', deletionSequence: 0 });
  });
});
