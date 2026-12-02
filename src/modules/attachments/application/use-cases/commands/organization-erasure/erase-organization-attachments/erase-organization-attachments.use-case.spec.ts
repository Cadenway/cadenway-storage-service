import { describe, expect, it, vi } from 'vitest';

import { AttachmentFactsUnsent } from '../../../../models/organization-erasure/attachment-facts-unsent.model.js';
import type { AttachmentOrganizationObjectEraser } from '../../../../ports/outbound/object-storage/organization-erasure/attachment-organization-object-eraser.port.js';
import type { AttachmentOrganizationErasure } from '../../../../ports/outbound/persistence/organization-erasure/attachment-organization-erasure.port.js';
import { EraseOrganizationAttachments } from './erase-organization-attachments.use-case.js';

const atelierNord = '019a5f3c-8d2e-7c4a-9b1f-3e5d7a9c1b2f';
const reservation = {
  organizationId: atelierNord,
  publicationId: '019a7003-4d5e-7f6a-8b9c-0d1e2f3a4b40',
  attachmentId: '019a7003-4d5e-7f6a-8b9c-0d1e2f3a4b41',
};
const second = { ...reservation, attachmentId: '019a7003-4d5e-7f6a-8b9c-0d1e2f3a4b42' };

function fixture(fenced = true) {
  const order: string[] = [];
  const store = {
    isFenced: vi.fn(() => Promise.resolve(fenced)),
    listIntakeBatch: vi.fn<AttachmentOrganizationErasure['listIntakeBatch']>(),
    deleteIntakeAttachments: vi.fn(() => {
      order.push('delete-reservations');
      return Promise.resolve();
    }),
    deleteRecords: vi.fn<AttachmentOrganizationErasure['deleteRecords']>(),
    forgetEntitlementRetry: vi.fn(() => Promise.resolve()),
    hasUnsentFacts: vi.fn(() => Promise.resolve(false)),
  };
  const objects = {
    eraseOrganizationObjects:
      vi.fn<AttachmentOrganizationObjectEraser['eraseOrganizationObjects']>(),
    eraseIntakeObjectHistory: vi.fn((_organizationId: string, key: string) => {
      order.push(key);
      return Promise.resolve();
    }),
  };
  return { order, store, objects, erase: new EraseOrganizationAttachments(store, objects) };
}

const signal = new AbortController().signal;

describe('EraseOrganizationAttachments', () => {
  it('refuses an organization that is not fenced as deleted', async () => {
    const { objects, erase } = fixture(false);

    await expect(
      erase.execute({ organizationId: atelierNord, phase: 'objects', signal }),
    ).rejects.toThrow('fenced');
    expect(objects.eraseOrganizationObjects).not.toHaveBeenCalled();
  });

  it('reports the object phase done once the prefix is empty', async () => {
    const { objects, erase } = fixture();
    objects.eraseOrganizationObjects.mockResolvedValueOnce(false).mockResolvedValueOnce(true);

    await expect(
      erase.execute({ organizationId: atelierNord, phase: 'objects', signal }),
    ).resolves.toEqual({ done: false });
    await expect(
      erase.execute({ organizationId: atelierNord, phase: 'objects', signal }),
    ).resolves.toEqual({ done: true });
  });

  it('erases the opaque Intake keys before deleting their reservations', async () => {
    const { order, store, erase } = fixture();
    store.listIntakeBatch
      .mockResolvedValueOnce({
        reservations: [
          {
            attachment: reservation,
            objectKeys: ['intake/019a7003-4d5e-7f6a-8b9c-0d1e2f3a4b04'],
          },
          { attachment: second, objectKeys: ['intake/019a7003-4d5e-7f6a-8b9c-0d1e2f3a4b05'] },
        ],
      })
      .mockResolvedValueOnce({ reservations: [] });

    await expect(
      erase.execute({ organizationId: atelierNord, phase: 'intake-objects', signal }),
    ).resolves.toEqual({ done: false });
    await expect(
      erase.execute({ organizationId: atelierNord, phase: 'intake-objects', signal }),
    ).resolves.toEqual({ done: true });
    // Each reservation is deleted as soon as its own keys are erased.
    expect(order).toEqual([
      'intake/019a7003-4d5e-7f6a-8b9c-0d1e2f3a4b04',
      'delete-reservations',
      'intake/019a7003-4d5e-7f6a-8b9c-0d1e2f3a4b05',
      'delete-reservations',
    ]);
    expect(store.deleteIntakeAttachments).toHaveBeenNthCalledWith(1, atelierNord, [reservation]);
    expect(store.deleteIntakeAttachments).toHaveBeenNthCalledWith(2, atelierNord, [second]);
  });

  it('deletes rows page by page and forgets the reconciliation retry at the end', async () => {
    const { store, erase } = fixture();
    store.deleteRecords.mockResolvedValueOnce(500).mockResolvedValueOnce(0);

    await expect(
      erase.execute({ organizationId: atelierNord, phase: 'records', signal }),
    ).resolves.toEqual({ done: false });
    expect(store.forgetEntitlementRetry).not.toHaveBeenCalled();
    await expect(
      erase.execute({ organizationId: atelierNord, phase: 'records', signal }),
    ).resolves.toEqual({ done: true });
    expect(store.forgetEntitlementRetry).toHaveBeenCalledWith(atelierNord);
  });

  it('does not complete while a fact of the organization still awaits the relay', async () => {
    const { store, erase } = fixture();
    store.deleteRecords.mockResolvedValue(0);
    store.hasUnsentFacts.mockResolvedValueOnce(true).mockResolvedValueOnce(false);

    await expect(
      erase.execute({ organizationId: atelierNord, phase: 'records', signal }),
    ).rejects.toBeInstanceOf(AttachmentFactsUnsent);
    expect(store.forgetEntitlementRetry).not.toHaveBeenCalled();
    await expect(
      erase.execute({ organizationId: atelierNord, phase: 'records', signal }),
    ).resolves.toEqual({ done: true });
  });
});
