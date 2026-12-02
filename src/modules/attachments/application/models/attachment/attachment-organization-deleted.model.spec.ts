import { describe, expect, it } from 'vitest';

import { AttachmentOrganizationDeleted } from './attachment-organization-deleted.model.js';
import { AttachmentRefusal } from './attachment-refusal.model.js';

describe('AttachmentOrganizationDeleted', () => {
  it('answers as an unknown attachment', () => {
    const refusal = new AttachmentOrganizationDeleted();

    expect(refusal).toBeInstanceOf(AttachmentRefusal);
    expect(refusal.reason).toBe('not-found');
  });

  it('drops the delivery of a deleted organization and keeps every other failure', async () => {
    await expect(
      AttachmentOrganizationDeleted.dropDelivery(() => Promise.resolve(3)),
    ).resolves.toBe(3);
    await expect(
      AttachmentOrganizationDeleted.dropDelivery(() =>
        Promise.reject(new AttachmentOrganizationDeleted()),
      ),
    ).resolves.toBeNull();
    await expect(
      AttachmentOrganizationDeleted.dropDelivery(() =>
        Promise.reject(new AttachmentRefusal('not-found')),
      ),
    ).rejects.toBeInstanceOf(AttachmentRefusal);
  });
});
