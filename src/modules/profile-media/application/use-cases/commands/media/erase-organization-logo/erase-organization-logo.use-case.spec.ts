import { describe, expect, it, vi } from 'vitest';

import type { ProfileMediaOrganizationErasure } from '../../../../ports/outbound/persistence/media/profile-media-organization-erasure.port.js';
import { EraseOrganizationLogo } from './erase-organization-logo.use-case.js';

const atelierNord = '019a5f3c-8d2e-7c4a-9b1f-3e5d7a9c1b2f';
const derivative = {
  uploadId: '019a7003-4d5e-7f6a-8b9c-0d1e2f3a4b33',
  objectId: '019a7003-4d5e-7f6a-8b9c-0d1e2f3a4b34',
};
const signal = new AbortController().signal;

function fixture(deleted = true) {
  const order: string[] = [];
  const store = {
    isDeleted: vi.fn(() => Promise.resolve(deleted)),
    listObjects: vi.fn<ProfileMediaOrganizationErasure['listObjects']>(),
    deleteObjects: vi.fn(() => {
      order.push('delete-ledger');
      return Promise.resolve();
    }),
    deleteReservations: vi.fn<ProfileMediaOrganizationErasure['deleteReservations']>(),
  };
  const objects = {
    eraseLogoObject: vi.fn(() => {
      order.push('erase-object');
      return Promise.resolve();
    }),
  };
  return { order, store, objects, erase: new EraseOrganizationLogo(store, objects) };
}

describe('EraseOrganizationLogo', () => {
  it('refuses a logo owner without the deletion fence', async () => {
    const { erase } = fixture(false);

    await expect(erase.execute({ organizationId: atelierNord, signal })).rejects.toThrow('fenced');
  });

  it('erases each object before its own ledger row, then the reservations', async () => {
    const { order, store, objects, erase } = fixture();
    const staging = { uploadId: derivative.uploadId, objectId: derivative.uploadId };
    store.listObjects.mockResolvedValueOnce([staging, derivative]).mockResolvedValue([]);
    store.deleteReservations.mockResolvedValueOnce(2).mockResolvedValueOnce(0);

    await expect(erase.execute({ organizationId: atelierNord, signal })).resolves.toEqual({
      done: false,
    });
    await expect(erase.execute({ organizationId: atelierNord, signal })).resolves.toEqual({
      done: false,
    });
    await expect(erase.execute({ organizationId: atelierNord, signal })).resolves.toEqual({
      done: true,
    });
    // Each ledger row is deleted as soon as its own object is erased.
    expect(order).toEqual(['erase-object', 'delete-ledger', 'erase-object', 'delete-ledger']);
    expect(store.deleteObjects).toHaveBeenNthCalledWith(2, atelierNord, [derivative]);
    expect(objects.eraseLogoObject).toHaveBeenCalledWith(atelierNord, derivative, signal);
  });
});
