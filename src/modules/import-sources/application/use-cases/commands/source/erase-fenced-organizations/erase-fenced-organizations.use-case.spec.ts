import { describe, expect, it, vi } from 'vitest';

import type { ImportSourceFenceQueue } from '../../../../ports/outbound/persistence/source/import-source-fence-queue.port.js';
import { EraseFencedOrganizations } from './erase-fenced-organizations.use-case.js';

const atelierNord = '01938f6e-6d1a-7c3e-9a51-2f0c4b8d7e10';
const other = '01938f6e-0000-7000-8000-000000000002';

function setUp(due: readonly string[]) {
  const claim = vi.fn<ImportSourceFenceQueue['claim']>();
  for (const organizationId of due) claim.mockResolvedValueOnce(organizationId);
  claim.mockResolvedValue(null);
  const finish = vi.fn<ImportSourceFenceQueue['finish']>().mockResolvedValue();
  const release = vi.fn<ImportSourceFenceQueue['release']>().mockResolvedValue();
  const erase = vi.fn<(input: { organizationId: string }) => Promise<{ done: boolean }>>();
  const contexts: string[] = [];
  const inOrganization = <T>(organizationId: string, work: () => Promise<T>): Promise<T> => {
    contexts.push(organizationId);
    return work();
  };
  return {
    useCase: new EraseFencedOrganizations({ claim, finish, release }, { execute: erase }),
    claim,
    finish,
    release,
    erase,
    contexts,
    inOrganization,
  };
}

describe('EraseFencedOrganizations', () => {
  const signal = new AbortController().signal;

  it('erases each due organization in its own tenant context, then records it', async () => {
    const { useCase, claim, finish, erase, contexts, inOrganization } = setUp([atelierNord]);
    erase.mockResolvedValueOnce({ done: false }).mockResolvedValue({ done: true });

    await expect(useCase.execute({ signal, inOrganization })).resolves.toEqual({
      erased: 1,
      failures: 0,
    });
    expect(claim).toHaveBeenCalledWith(300_000);
    expect(contexts).toEqual([atelierNord, atelierNord]);
    expect(finish).toHaveBeenCalledExactlyOnceWith(atelierNord);
  });

  it('puts a large organization back after its steps and keeps a failed one leased', async () => {
    const { useCase, finish, release, erase, inOrganization } = setUp([atelierNord, other]);
    erase.mockImplementation(({ organizationId }) =>
      organizationId === atelierNord
        ? Promise.resolve({ done: false })
        : Promise.reject(new Error('unavailable')),
    );

    await expect(useCase.execute({ signal, inOrganization })).resolves.toEqual({
      erased: 0,
      failures: 1,
    });
    expect(release).toHaveBeenCalledExactlyOnceWith(atelierNord);
    expect(finish).not.toHaveBeenCalled();
    expect(
      erase.mock.calls.filter(([{ organizationId }]) => organizationId === atelierNord),
    ).toHaveLength(20);
  });
});
