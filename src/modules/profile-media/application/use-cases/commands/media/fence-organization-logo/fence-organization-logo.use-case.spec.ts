import { describe, expect, it, vi } from 'vitest';

import { FenceOrganizationLogo } from './fence-organization-logo.use-case.js';

describe('FenceOrganizationLogo', () => {
  it('fences the logo owner of the organization as a deleted owner', async () => {
    const remove = vi.fn().mockResolvedValue({ applied: true });

    await new FenceOrganizationLogo({ execute: remove }).execute({
      organizationId: '019A5F3C-8D2E-7C4A-9B1F-3E5D7A9C1B2F',
    });

    expect(remove).toHaveBeenCalledWith({
      owner: { kind: 'organization-logo', id: '019a5f3c-8d2e-7c4a-9b1f-3e5d7a9c1b2f' },
    });
  });
});
