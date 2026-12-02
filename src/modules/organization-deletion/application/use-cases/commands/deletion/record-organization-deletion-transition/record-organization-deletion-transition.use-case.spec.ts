import { describe, expect, it } from 'vitest';

import { OrganizationDeletion } from '../../../../../domain/aggregates/deletion/organization-deletion.aggregate.js';
import type { OrganizationDeletionTransaction } from '../../../../models/deletion/organization-deletion-transaction.model.js';
import { RecordOrganizationDeletionTransition } from './record-organization-deletion-transition.use-case.js';

const atelierNord = '019a5f3c-8d2e-7c4a-9b1f-3e5d7a9c1b2f';

/** An in-memory deletion state of one organization behind the unit of work. */
function store() {
  const state: { current: OrganizationDeletion | null } = { current: null };
  const transaction: OrganizationDeletionTransaction = {
    lock: () => Promise.resolve(state.current),
    save: (deletion) => {
      state.current = deletion;
      return Promise.resolve();
    },
  };
  const record = new RecordOrganizationDeletionTransition({
    run: (organizationId, work) => {
      expect(organizationId).toBe(atelierNord);
      return work(transaction);
    },
  });
  return { state, record };
}

describe('RecordOrganizationDeletionTransition', () => {
  it('keeps a cancellation that arrives before its scheduling', async () => {
    const { state, record } = store();

    await expect(
      record.execute({ organizationId: atelierNord, status: 'cancelled', deletionSequence: 2 }),
    ).resolves.toEqual({ applied: true });
    await expect(
      record.execute({ organizationId: atelierNord, status: 'scheduled', deletionSequence: 1 }),
    ).resolves.toEqual({ applied: false });
    expect(state.current?.snapshot).toMatchObject({ status: 'cancelled', deletionSequence: 2 });
  });

  it('changes nothing after the final deletion', async () => {
    const { state, record } = store();
    state.current = OrganizationDeletion.deletedFirst(
      atelierNord,
      4,
      new Date('2027-01-01T10:00:05Z'),
      new Date('2027-01-01T10:00:06Z'),
    );

    await expect(
      record.execute({ organizationId: atelierNord, status: 'scheduled', deletionSequence: 5 }),
    ).resolves.toEqual({ applied: false });
    expect(state.current.snapshot.status).toBe('deleted');
  });
});
