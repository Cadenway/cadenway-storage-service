import { ListDeletedOrganizationsInternalResponse } from '@cadenway/contracts/validators/internal/organization-service';
import { ProblemException } from '@cadenway/nest-common';
import type { InternalHttpClient } from '@cadenway/nest-common';
import { assertNoActiveTransaction } from '@cadenway/nest-common/database';

import type { DeletedOrganizationPage } from '../../../application/models/deletion/deleted-organization-page.model.js';
import type { DeletedOrganizationDirectory } from '../../../application/ports/outbound/organization/deletion/deleted-organization-directory.port.js';

/** Largest page the export serves. */
const PAGE_SIZE = 100;

/**
 * `DeletedOrganizationDirectory` on `GET /internal/v1/deleted-organizations` of
 * organization-service (`listDeletedOrganizationsInternal`), signed with the `system` actor
 * `storage-service`, the issuer, and no organization, role or scope, as the operation requires.
 * Only a `200` whose body the generated validator accepts answers a page; a `400` answers a cursor
 * the export no longer accepts; anything else throws, so the run stops and the cursor stays. Never
 * called inside a transaction.
 */
export class HttpDeletedOrganizations implements DeletedOrganizationDirectory {
  // #region Constructor
  /** Takes the client of organization-service signed as `storage-service`. */
  public constructor(private readonly organization: InternalHttpClient) {}
  // #endregion

  // #region Methods
  /** Reads the page after `cursor`. */
  public async list(cursor: string | null, signal: AbortSignal): Promise<DeletedOrganizationPage> {
    assertNoActiveTransaction();
    const query = new URLSearchParams({ limit: String(PAGE_SIZE) });
    if (cursor !== null) query.set('cursor', cursor);
    let response: Response;
    try {
      response = await this.organization.fetch(`/internal/v1/deleted-organizations?${query}`, {
        claims: {
          organizationId: null,
          actor: { type: 'system', id: 'storage-service' },
          scopes: [],
        },
        headers: { accept: 'application/json, application/problem+json' },
        signal,
        cache: 'no-store',
      });
    } catch (error) {
      if (
        cursor !== null &&
        error instanceof ProblemException &&
        error.problem.status === 400 &&
        error.problem.code === 'request.invalid'
      ) {
        return { kind: 'invalid-cursor' };
      }
      throw error;
    }
    if (response.status !== 200) {
      void response.body?.cancel().catch(() => undefined);
      throw new Error('organization-service answered the deleted organizations without a page.');
    }
    const page = ListDeletedOrganizationsInternalResponse.parse(await response.json());
    return {
      kind: 'page',
      items: page.items.map(({ organizationId, deletedAt }) => ({
        organizationId: organizationId.toLowerCase(),
        deletedAt: new Date(deletedAt),
      })),
      nextCursor: page.nextCursor,
    };
  }
  // #endregion
}
