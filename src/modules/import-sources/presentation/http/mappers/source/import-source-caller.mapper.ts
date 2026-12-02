import { getOrganizationContext, ProblemException } from '@cadenway/nest-common';

interface Caller {
  // #region Properties
  /** Organization of the verified internal token. */
  readonly organizationId: string;

  /** Actor of the verified internal token. */
  readonly actorId: string;
  // #endregion
}

function verifiedCaller(type: 'user' | 'system'): Caller {
  const context = getOrganizationContext();
  if (context?.actor.type !== type || context.actor.id === null) {
    throw new ProblemException({ status: 403, code: 'auth.actor-not-allowed' });
  }
  if (context.organizationId === null) {
    throw new ProblemException({ status: 403, code: 'auth.organization-required' });
  }
  return {
    organizationId: context.organizationId.toLowerCase(),
    actorId: context.actor.id.toLowerCase(),
  };
}

/** The organization and the uploader of a transfer signed for the gateway's `user` actor. */
export function importSourceUploader(): {
  readonly organizationId: string;
  readonly uploaderUserId: string;
} {
  const { organizationId, actorId } = verifiedCaller('user');
  return { organizationId, uploaderUserId: actorId };
}

/** The organization of a read or deletion by task-service's own system actor only. */
export function importSourceReader(): string {
  const { organizationId, actorId } = verifiedCaller('system');
  if (actorId !== 'task-service') {
    throw new ProblemException({ status: 403, code: 'auth.actor-not-allowed' });
  }
  return organizationId;
}
