import { describe, expect, it } from 'vitest';

import { OrganizationDeletionError } from '../../errors/deletion/organization-deletion.error.js';
import { ERASURE_DELAY_MS, OrganizationDeletion } from './organization-deletion.aggregate.js';

const atelierNord = '019A5F3C-8D2E-7C4A-9B1F-3E5D7A9C1B2F';
const deletedAt = new Date('2027-01-01T10:00:05Z');
const observedAt = new Date('2027-01-01T10:00:06Z');

describe('OrganizationDeletion', () => {
  it('applies a scheduling and a cancellation only when their sequence is newer', () => {
    const scheduled = OrganizationDeletion.observe(atelierNord, 'scheduled', 1);
    const cancelled = scheduled.transition('cancelled', 2);

    expect(scheduled.snapshot).toEqual({
      organizationId: atelierNord.toLowerCase(),
      status: 'scheduled',
      deletionSequence: 1,
      deletedAt: null,
      eraseAfter: null,
    });
    expect(cancelled?.snapshot).toMatchObject({ status: 'cancelled', deletionSequence: 2 });
    expect(cancelled?.transition('cancelled', 2)).toBeNull();
    expect(cancelled?.transition('scheduled', 3)?.snapshot).toMatchObject({
      status: 'scheduled',
      deletionSequence: 3,
    });
  });

  it('ignores a scheduling that arrives after its own cancellation', () => {
    const cancelled = OrganizationDeletion.observe(atelierNord, 'cancelled', 2);

    expect(cancelled.transition('scheduled', 1)).toBeNull();
    expect(cancelled.snapshot).toMatchObject({ status: 'cancelled', deletionSequence: 2 });
  });

  it('makes the final deletion win whatever sequence was applied before', () => {
    const cancelled = OrganizationDeletion.observe(atelierNord, 'cancelled', 5);
    const deleted = cancelled.delete(4, deletedAt, observedAt);

    expect(deleted?.snapshot).toEqual({
      organizationId: atelierNord.toLowerCase(),
      status: 'deleted',
      deletionSequence: 5,
      deletedAt,
      eraseAfter: new Date(observedAt.getTime() + ERASURE_DELAY_MS),
    });
    expect(deleted?.deleted).toBe(true);
  });

  it('drops every transition and repeated deletion after the final deletion', () => {
    const deleted = OrganizationDeletion.deletedFirst(atelierNord, 2, deletedAt, observedAt);

    expect(deleted.transition('scheduled', 3)).toBeNull();
    expect(deleted.transition('cancelled', 9)).toBeNull();
    expect(deleted.delete(7, deletedAt, observedAt)).toBeNull();
    expect(deleted.delete(null, deletedAt, observedAt)).toBeNull();
  });

  it('records a deletion found without a sequence and keeps the applied one', () => {
    const recovered = OrganizationDeletion.deletedFirst(atelierNord, null, deletedAt, observedAt);
    const afterScheduling = OrganizationDeletion.observe(atelierNord, 'scheduled', 3).delete(
      null,
      deletedAt,
      observedAt,
    );

    expect(recovered.snapshot.deletionSequence).toBe(0);
    expect(afterScheduling?.snapshot.deletionSequence).toBe(3);
  });

  it('refuses a sequence organization-service never sends and an impossible state', () => {
    expect(() => OrganizationDeletion.observe(atelierNord, 'scheduled', 0)).toThrow(
      OrganizationDeletionError,
    );
    expect(() =>
      OrganizationDeletion.observe(atelierNord, 'scheduled', 1).transition('cancelled', 1.5),
    ).toThrow(OrganizationDeletionError);
    expect(() =>
      OrganizationDeletion.restore({
        organizationId: atelierNord,
        status: 'scheduled',
        deletionSequence: 1,
        deletedAt,
        eraseAfter: null,
      }),
    ).toThrow(OrganizationDeletionError);
    expect(() =>
      OrganizationDeletion.restore({
        organizationId: atelierNord,
        status: 'cancelled',
        deletionSequence: 0,
        deletedAt: null,
        eraseAfter: null,
      }),
    ).toThrow(OrganizationDeletionError);
  });
});
