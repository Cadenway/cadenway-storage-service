import type { DeleteProfileMediaOwner } from '../delete-profile-media-owner/delete-profile-media-owner.use-case.js';
import type { FenceOrganizationLogoInput } from './fence-organization-logo.input.js';
import type { FenceOrganizationLogoOutput } from './fence-organization-logo.output.js';

/**
 * Fences the logo owner of an organization deleted for good, as `user.deleted.v1` fences an
 * account: its current logo is retired, its reservations are scheduled for cleanup, and no later
 * transfer, preparation or owner fact of the organization writes a record. Joins the caller's
 * tenant transaction. Idempotent.
 */
export class FenceOrganizationLogo {
  // #region Constructor
  /** Binds the owner deletion of Profile Media. */
  public constructor(private readonly remove: Pick<DeleteProfileMediaOwner, 'execute'>) {}
  // #endregion

  // #region Methods
  /** Records the deletion fence of the organization's logo owner. */
  public async execute(input: FenceOrganizationLogoInput): Promise<FenceOrganizationLogoOutput> {
    await this.remove.execute({
      owner: { kind: 'organization-logo', id: input.organizationId.toLowerCase() },
    });
    return undefined;
  }
  // #endregion
}
