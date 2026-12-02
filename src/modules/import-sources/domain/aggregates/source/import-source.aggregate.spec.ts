import { describe, expect, it } from 'vitest';

import { ImportSourceError } from '../../errors/source/import-source.error.js';
import {
  looksLikeImportText,
  matchesImportMediaType,
  MAX_IMPORT_SOURCE_BYTES,
} from '../../policies/source/import-source-file.policy.js';
import type { ImportSourceDeclaration } from '../../value-objects/source/import-source-declaration.value-object.js';
import { ImportSource } from './import-source.aggregate.js';

/** Atelier Nord imports a Jira CSV export reserved by Camille Martin (CM). */
const now = new Date('2026-11-20T14:00:00.000Z');
const declaration: ImportSourceDeclaration = {
  organizationId: '01938f6e-6d1a-7c3e-9a51-2f0c4b8d7e10',
  uploadId: '019a7010-4b5c-7d6e-8f7a-9b0c1d2e3f50',
  uploaderUserId: '01938f6e-8a42-7d5b-b2c9-5e1f3a6d9c24',
  fileName: 'Sprint 14 CAD-482.CSV',
  contentType: 'text/csv',
  sizeBytes: 184_320,
  expiresAt: new Date('2026-11-20T14:05:00.000Z'),
};
const transferExpiresAt = new Date('2026-11-20T14:04:59.000Z');

function refusal(work: () => unknown): string | null {
  try {
    work();
    return null;
  } catch (error) {
    if (error instanceof ImportSourceError) return error.reason;
    throw error;
  }
}

describe('ImportSource', () => {
  it('records a pending source whose erasure is due one hour before its 48-hour retention ends', () => {
    const source = ImportSource.reserve(declaration, transferExpiresAt, now);
    const { organizationId, uploadId, ...file } = declaration;

    expect(source.snapshot).toEqual({
      organizationId,
      uploadId,
      status: 'pending',
      file: { ...file, transferExpiresAt },
      cleanupAfter: new Date('2026-11-22T13:04:59.000Z'),
    });
  });

  it('pairs each media type with its extension and bounds the size to 20 MiB', () => {
    expect(
      refusal(() => {
        ImportSource.requireSignable(declaration, now);
      }),
    ).toBeNull();
    expect(
      refusal(() => {
        ImportSource.requireSignable(
          { ...declaration, fileName: 'board.json', contentType: 'application/json' },
          now,
        );
      }),
    ).toBeNull();
    expect(
      refusal(() => {
        ImportSource.requireSignable({ ...declaration, fileName: 'export.json' }, now);
      }),
    ).toBe('unsupported-type');
    expect(
      refusal(() => {
        ImportSource.requireSignable({ ...declaration, contentType: 'application/zip' }, now);
      }),
    ).toBe('unsupported-type');
    expect(
      refusal(() => {
        ImportSource.requireSignable(
          { ...declaration, sizeBytes: MAX_IMPORT_SOURCE_BYTES + 1 },
          now,
        );
      }),
    ).toBe('file-too-large');
    expect(
      refusal(() => {
        ImportSource.requireSignable({ ...declaration, sizeBytes: MAX_IMPORT_SOURCE_BYTES }, now);
      }),
    ).toBeNull();
  });

  it('refuses a first signing once the reservation expired or beyond the reservation horizon', () => {
    expect(
      refusal(() => {
        ImportSource.requireSignable(declaration, declaration.expiresAt);
      }),
    ).toBe('upload-expired');
    expect(
      refusal(() => {
        ImportSource.requireSignable(
          { ...declaration, expiresAt: new Date(now.getTime() + 3_600_001) },
          now,
        );
      }),
    ).toBe('invalid-state');
  });

  it('never records a transfer outliving the reservation or five minutes', () => {
    const late = new Date(declaration.expiresAt.getTime() + 1);
    expect(refusal(() => ImportSource.reserve(declaration, late, now))).toBe('invalid-state');
    const long = { ...declaration, expiresAt: new Date(now.getTime() + 600_000) };
    expect(refusal(() => ImportSource.reserve(long, new Date(now.getTime() + 300_001), now))).toBe(
      'invalid-state',
    );
    expect(refusal(() => ImportSource.reserve(declaration, now, now))).toBe('invalid-state');
  });

  it('replays only the same declaration of the same uploader', () => {
    const source = ImportSource.reserve(declaration, transferExpiresAt, now);

    expect(
      refusal(() => {
        source.assertReplay(declaration);
      }),
    ).toBeNull();
    expect(
      refusal(() => {
        source.assertReplay({
          ...declaration,
          uploaderUserId: '01938f6e-0000-7000-8000-000000000003',
        });
      }),
    ).toBe('key-reused');
    expect(
      refusal(() => {
        source.assertReplay({ ...declaration, sizeBytes: 184_321 });
      }),
    ).toBe('key-reused');
    expect(
      refusal(() => {
        source.assertReplay({ ...declaration, expiresAt: new Date('2026-11-20T14:04:00Z') });
      }),
    ).toBe('key-reused');
  });

  it('refuses every signing of an upload id deleted before its first signing, for 48 hours', () => {
    const tombstone = ImportSource.tombstone(declaration.organizationId, declaration.uploadId, now);

    expect(tombstone.snapshot).toMatchObject({
      status: 'deleted',
      file: null,
      cleanupAfter: new Date('2026-11-22T14:00:00.000Z'),
    });
    expect(
      refusal(() => {
        tombstone.assertReplay(declaration);
      }),
    ).toBe('upload-expired');
    expect(refusal(() => tombstone.requireReadable(now))).toBe('not-found');
    expect(tombstone.delete(now)).toBe(tombstone);
  });

  it('fences a deleted source and makes it due once no transfer can still write it', () => {
    const source = ImportSource.reserve(declaration, declaration.expiresAt, now);
    const deleted = source.delete(now);

    expect(deleted.snapshot.status).toBe('deleted');
    expect(deleted.snapshot.cleanupAfter).toEqual(new Date('2026-11-20T14:05:15.000Z'));
    expect(refusal(() => deleted.requireReadable(now))).toBe('not-found');
    expect(refusal(() => deleted.store())).toBe('not-found');
    expect(
      refusal(() => {
        deleted.assertReplay(declaration);
      }),
    ).toBe('upload-expired');
    expect(deleted.delete(now)).toBe(deleted);

    const later = new Date('2026-11-21T09:00:00.000Z');
    expect(source.delete(later).snapshot.cleanupAfter).toEqual(later);
  });

  it('stops reads one hour before the end of the retention', () => {
    const source = ImportSource.reserve(declaration, transferExpiresAt, now);

    expect(source.requireReadable(new Date('2026-11-22T13:04:58.999Z'))).toMatchObject({
      contentType: 'text/csv',
    });
    expect(refusal(() => source.requireReadable(new Date('2026-11-22T13:04:59.000Z')))).toBe(
      'not-found',
    );
  });

  it('publishes the stored copy once', () => {
    const stored = ImportSource.reserve(declaration, transferExpiresAt, now).store();

    expect(stored.stored).toBe(true);
    expect(stored.store()).toBe(stored);
  });

  it('restores only a valid persisted state', () => {
    const snapshot = ImportSource.reserve(declaration, transferExpiresAt, now).snapshot;

    expect(ImportSource.restore(snapshot).snapshot).toEqual(snapshot);
    expect(
      refusal(() => ImportSource.restore({ ...snapshot, status: 'ready' as unknown as 'pending' })),
    ).toBe('invalid-state');
    expect(refusal(() => ImportSource.restore({ ...snapshot, file: null }))).toBe('invalid-state');
    expect(refusal(() => ImportSource.restore({ ...snapshot, uploadId: 'not-an-id' }))).toBe(
      'invalid-state',
    );
  });
});

describe('looksLikeImportText', () => {
  it('accepts JSON and CSV text, including headers that start like binary signatures', () => {
    for (const text of ['{"boards":[]}', '﻿Key,Summary\r\n', 'BM,Sprint 14\n', 'MZ,CAD-482\tx\n']) {
      expect(looksLikeImportText(Buffer.from(text))).toBe(true);
    }
  });

  it('refuses NUL bytes and control characters other than tab, line and form feeds', () => {
    expect(looksLikeImportText(Buffer.from([0x4b, 0x00, 0x65]))).toBe(false);
    expect(looksLikeImportText(Buffer.from([0x50, 0x4b, 0x03, 0x04]))).toBe(false);
    expect(looksLikeImportText(Buffer.from([0x41, 0x1b]))).toBe(false);
  });
});

describe('matchesImportMediaType', () => {
  it('requires a JSON file to start with an object or an array after a BOM and white space', () => {
    for (const text of ['{"boards":[]}', '\uFEFF  \r\n[1]', '\t{}']) {
      expect(matchesImportMediaType('application/json', Buffer.from(text))).toBe(true);
    }
    for (const text of ['Key,Summary\n', '"text"', '   ']) {
      expect(matchesImportMediaType('application/json', Buffer.from(text))).toBe(false);
    }
  });

  it('refuses a CSV file that starts like JSON', () => {
    expect(matchesImportMediaType('text/csv', Buffer.from('\uFEFFKey,Summary\n'))).toBe(true);
    expect(matchesImportMediaType('text/csv', Buffer.from('"Key","Summary"\n'))).toBe(true);
    expect(matchesImportMediaType('text/csv', Buffer.from(' {"boards":[]}'))).toBe(false);
    expect(matchesImportMediaType('text/csv', Buffer.from('[1,2]'))).toBe(false);
  });
});
