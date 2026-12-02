import { describe, expect, it, vi } from 'vitest';

import type { OrganizationErasureClaim } from '../../../../models/deletion/organization-erasure-claim.model.js';
import type { OrganizationErasurePhase } from '../../../../models/deletion/organization-erasure-phase.model.js';
import type { OrganizationDataEraser } from '../../../../ports/outbound/storage/deletion/organization-data-eraser.port.js';
import type { OrganizationErasureQueue } from '../../../../ports/outbound/persistence/deletion/organization-erasure-queue.port.js';
import { EraseDeletedOrganizations } from './erase-deleted-organizations.use-case.js';

const atelierNord = '019a5f3c-8d2e-7c4a-9b1f-3e5d7a9c1b2f';
const studioPivot = '019a5f40-2b6d-7e1a-8c3f-5d7e9a1b3c50';
const inOrganization = <T>(_organizationId: string, work: () => Promise<T>): Promise<T> => work();

function queue(claims: readonly OrganizationErasureClaim[]) {
  const pending = [...claims];
  const saved: string[] = [];
  const port = {
    claimNext: vi.fn(() => Promise.resolve(pending.shift() ?? null)),
    advance: vi.fn((claim: OrganizationErasureClaim, phase: OrganizationErasurePhase) => {
      saved.push(`${claim.organizationId}:${phase}`);
      return Promise.resolve(true);
    }),
    finish: vi.fn((claim: OrganizationErasureClaim) => {
      saved.push(`${claim.organizationId}:done`);
      return Promise.resolve(true);
    }),
    release: vi.fn<OrganizationErasureQueue['release']>(() => Promise.resolve()),
  };
  return { port, saved };
}

describe('EraseDeletedOrganizations', () => {
  it('runs the phases in order and saves each step until the erasure completes', async () => {
    const { port, saved } = queue([
      { organizationId: atelierNord, leaseId: 'lease-1', phase: 'attachment-objects' },
    ]);
    // Two pages of objects, then each phase finds nothing left.
    const left: Record<OrganizationErasurePhase, number> = {
      'attachment-objects': 2,
      'intake-objects': 0,
      logos: 1,
      'attachment-records': 0,
    };
    const erase = vi.fn((_organizationId: string, phase: OrganizationErasurePhase) => {
      if (left[phase] === 0) return Promise.resolve(true);
      left[phase] -= 1;
      return Promise.resolve(false);
    });

    const counts = await new EraseDeletedOrganizations(port, { erase }).execute({
      signal: new AbortController().signal,
      inOrganization,
    });

    expect(counts).toEqual({ steps: 7, erased: 1, failures: 0 });
    expect(saved).toEqual([
      `${atelierNord}:attachment-objects`,
      `${atelierNord}:attachment-objects`,
      `${atelierNord}:intake-objects`,
      `${atelierNord}:logos`,
      `${atelierNord}:logos`,
      `${atelierNord}:attachment-records`,
      `${atelierNord}:done`,
    ]);
  });

  it('resumes the saved phase of a previous worker', async () => {
    const { port } = queue([{ organizationId: atelierNord, leaseId: 'lease-2', phase: 'logos' }]);
    const erase = vi.fn<OrganizationDataEraser['erase']>(() => Promise.resolve(true));

    await new EraseDeletedOrganizations(port, { erase }).execute({
      signal: new AbortController().signal,
      inOrganization,
    });

    expect(erase.mock.calls.map(([, phase]) => phase)).toEqual(['logos', 'attachment-records']);
  });

  it('stops an organization whose lease was lost without releasing the new holder', async () => {
    const { port } = queue([
      { organizationId: atelierNord, leaseId: 'lease-3', phase: 'attachment-objects' },
    ]);
    port.advance.mockResolvedValueOnce(false);
    const erase = vi.fn(() => Promise.resolve(false));

    const counts = await new EraseDeletedOrganizations(port, { erase }).execute({
      signal: new AbortController().signal,
      inOrganization,
    });

    expect(erase).toHaveBeenCalledTimes(1);
    expect(port.release).not.toHaveBeenCalled();
    expect(counts.erased).toBe(0);
  });

  it('backs off a failed organization and goes on with the next one', async () => {
    const failed = { organizationId: atelierNord, leaseId: 'lease-4', phase: 'logos' } as const;
    const { port } = queue([
      failed,
      { organizationId: studioPivot, leaseId: 'lease-5', phase: 'attachment-records' },
    ]);
    const erase = vi.fn((organizationId: string) =>
      organizationId === atelierNord
        ? Promise.reject(new Error('Object storage is unavailable.'))
        : Promise.resolve(true),
    );

    const counts = await new EraseDeletedOrganizations(port, { erase }).execute({
      signal: new AbortController().signal,
      inOrganization,
    });

    expect(counts).toEqual({ steps: 1, erased: 1, failures: 1 });
    expect(port.release).toHaveBeenCalledWith(failed, true);
  });
});
