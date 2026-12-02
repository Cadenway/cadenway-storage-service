import { ProblemException } from '@cadenway/nest-common';
import type { InternalHttpClient } from '@cadenway/nest-common';
import { describe, expect, it, vi } from 'vitest';

import { HttpDeletedOrganizations } from './http-deleted-organizations.adapter.js';

const studioPivot = '019a5f40-2b6d-7e1a-8c3f-5d7e9a1b3c50';

function client(answer: () => Promise<Response>) {
  const fetch = vi.fn<InternalHttpClient['fetch']>(answer);
  return {
    fetch,
    adapter: new HttpDeletedOrganizations({ fetch } as unknown as InternalHttpClient),
  };
}

describe('HttpDeletedOrganizations', () => {
  it('reads a page signed as the Storage system actor without an organization', async () => {
    const { fetch, adapter } = client(() =>
      Promise.resolve(
        Response.json({
          items: [
            {
              organizationId: studioPivot.toUpperCase(),
              deletedAt: '2026-11-20T03:00:00Z',
              ownerUserId: '019a5f3c-a1b2-7c3d-8e4f-5a6b7c8d9e32',
              organization: { name: 'Studio Pivot' },
            },
          ],
          nextCursor: 'next-page',
        }),
      ),
    );

    await expect(adapter.list('saved-cursor', new AbortController().signal)).resolves.toEqual({
      kind: 'page',
      items: [{ organizationId: studioPivot, deletedAt: new Date('2026-11-20T03:00:00Z') }],
      nextCursor: 'next-page',
    });
    const [path, init] = fetch.mock.calls[0] ?? [];
    expect(path).toBe('/internal/v1/deleted-organizations?limit=100&cursor=saved-cursor');
    expect(init?.claims).toEqual({
      organizationId: null,
      actor: { type: 'system', id: 'storage-service' },
      scopes: [],
    });
  });

  it('reports a refused cursor so the scan starts over', async () => {
    const { adapter } = client(() =>
      Promise.reject(new ProblemException({ status: 400, code: 'request.invalid' })),
    );

    await expect(adapter.list('rotated', new AbortController().signal)).resolves.toEqual({
      kind: 'invalid-cursor',
    });
    await expect(adapter.list(null, new AbortController().signal)).rejects.toBeInstanceOf(
      ProblemException,
    );
  });

  it('confirms nothing from a body outside the contract', async () => {
    const { adapter } = client(() => Promise.resolve(Response.json({ items: 'none' })));

    await expect(adapter.list(null, new AbortController().signal)).rejects.toThrow();
  });
});
