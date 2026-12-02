import { generateKeyPairSync } from 'node:crypto';

import { CONFIG, createApplication, InternalTokenSigner } from '@cadenway/nest-common';
import type { Ed25519PublicJwk } from '@cadenway/nest-common';
import { Module } from '@nestjs/common';
import type { MiddlewareConsumer, NestModule } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { noStoreImportSources } from '../../../../../../infrastructure/http/no-store-import-sources.middleware.js';
import { ImportSourceError } from '../../../../application/models/source/import-source-refusal.model.js';
import { ImportSourceUnavailable } from '../../../../application/models/source/import-source-unavailable.model.js';
import { DeleteImportSource } from '../../../../application/use-cases/commands/source/delete-import-source/delete-import-source.use-case.js';
import { SignImportSourceTransfer } from '../../../../application/use-cases/commands/source/sign-import-source-transfer/sign-import-source-transfer.use-case.js';
import { ReadImportSource } from '../../../../application/use-cases/queries/source/read-import-source/read-import-source.use-case.js';
import { ImportSourcesController } from './import-sources.controller.js';

const organizationId = '01938f6e-6d1a-7c3e-9a51-2f0c4b8d7e10';
const camilleMartinId = '01938f6e-8a42-7d5b-b2c9-5e1f3a6d9c24';
const uploadId = '019a7010-4b5c-7d6e-8f7a-9b0c1d2e3f50';
const route = `/internal/v1/import-sources/${uploadId.toUpperCase()}`;
const body = {
  expiresAt: '2026-11-20T14:05:00Z',
  fileName: 'export-projets.csv',
  contentType: 'text/csv',
  sizeBytes: 184_320,
};
const capability = {
  uploadId,
  method: 'POST',
  url: 'https://files.example.test/cadenway',
  fields: { ticket: 'fixture-ticket' },
  expiresAt: '2026-11-20T14:05:00.000Z',
} as const;
const sign = vi.fn<SignImportSourceTransfer['execute']>();
const read = vi.fn<ReadImportSource['execute']>();
const remove = vi.fn<DeleteImportSource['execute']>();
const config = { STORAGE_IMPORTS_ENABLED: true };

/** Hosts the routes with the same guards, validation and middleware as production. */
@Module({
  controllers: [ImportSourcesController],
  providers: [
    { provide: SignImportSourceTransfer, useValue: { execute: sign } },
    { provide: ReadImportSource, useValue: { execute: read } },
    { provide: DeleteImportSource, useValue: { execute: remove } },
    { provide: CONFIG, useValue: config },
  ],
})
class ImportSourceRouteModule implements NestModule {
  // #region Methods
  /** Installs caching protection before guards and validation. */
  public configure(consumer: MiddlewareConsumer): void {
    consumer.apply(noStoreImportSources).forRoutes(ImportSourcesController);
  }
  // #endregion
}

async function signerFor(
  issuer: string,
): Promise<{ readonly signer: InternalTokenSigner; readonly publicJwk: Ed25519PublicJwk }> {
  const { x, d } = generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' });
  if (x === undefined || d === undefined) throw new Error('The test key could not be generated.');
  const publicJwk: Ed25519PublicJwk = { kty: 'OKP', crv: 'Ed25519', kid: issuer, x };
  const signer = await InternalTokenSigner.create({ issuer, privateJwk: { ...publicJwk, d } });
  return { signer, publicJwk };
}

function streamOf(text: string, sizeBytes = Buffer.byteLength(text)) {
  return {
    sizeBytes,
    chunks: (async function* () {
      yield await Promise.resolve(Buffer.from(text));
    })(),
    cancel: vi.fn(),
  };
}

describe('ImportSourcesController', () => {
  let app: NestExpressApplication;
  let gatewayUser: string;
  let gatewaySystem: string;
  let taskSystem: string;
  let taskUser: string;
  let taskOtherSystem: string;

  beforeAll(async () => {
    const [gateway, task] = await Promise.all([
      signerFor('api-gateway'),
      signerFor('task-service'),
    ]);
    const tokens = await Promise.all([
      gateway.signer.sign('storage-service', {
        organizationId,
        actor: { type: 'user', id: camilleMartinId },
      }),
      gateway.signer.sign('storage-service', {
        organizationId,
        actor: { type: 'system', id: 'task-service' },
      }),
      task.signer.sign('storage-service', {
        organizationId,
        actor: { type: 'system', id: 'task-service' },
      }),
      task.signer.sign('storage-service', {
        organizationId,
        actor: { type: 'user', id: camilleMartinId },
      }),
      task.signer.sign('storage-service', {
        organizationId,
        actor: { type: 'system', id: 'automation-service' },
      }),
    ]);
    [gatewayUser, gatewaySystem, taskSystem, taskUser, taskOtherSystem] = tokens.map(
      (token) => `Bearer ${token}`,
    ) as [string, string, string, string, string];
    app = await createApplication(ImportSourceRouteModule, {
      service: 'storage-service',
      config: { LOG_LEVEL: 'silent' },
      internalToken: {
        verifier: {
          audience: 'storage-service',
          trustedIssuers: { 'api-gateway': [gateway.publicJwk], 'task-service': [task.publicJwk] },
        },
      },
    });
    await app.init();
  });

  beforeEach(() => {
    config.STORAGE_IMPORTS_ENABLED = true;
    sign.mockReset().mockResolvedValue({ capability });
    read.mockReset();
    remove.mockReset().mockResolvedValue({ found: true });
  });

  afterAll(async () => {
    await app.close();
  });

  it('signs the transfer for the gateway user in the token organization', async () => {
    const result = await request(app.getHttpServer())
      .post(`${route}/transfer`)
      .set('Authorization', gatewayUser)
      .send(body);

    expect(result.status).toBe(200);
    expect(result.headers['cache-control']).toBe('no-store');
    expect(result.body).toEqual(capability);
    expect(sign).toHaveBeenCalledExactlyOnceWith({
      organizationId,
      uploaderUserId: camilleMartinId,
      uploadId,
      fileName: body.fileName,
      contentType: body.contentType,
      sizeBytes: body.sizeBytes,
      expiresAt: new Date(body.expiresAt),
      signal: expect.any(AbortSignal) as AbortSignal,
    });
  });

  it('answers the contract codes for a size above 20 MiB and another media type', async () => {
    const tooLarge = await request(app.getHttpServer())
      .post(`${route}/transfer`)
      .set('Authorization', gatewayUser)
      .send({ ...body, sizeBytes: 20_971_521 });
    expect(tooLarge.status).toBe(422);
    expect(tooLarge.body).toMatchObject({ code: 'import-source.file-too-large' });

    const unsupported = await request(app.getHttpServer())
      .post(`${route}/transfer`)
      .set('Authorization', gatewayUser)
      .send({ ...body, contentType: 'application/zip' });
    expect(unsupported.status).toBe(422);
    expect(unsupported.body).toMatchObject({ code: 'import-source.unsupported-type' });

    const malformed = await request(app.getHttpServer())
      .post(`${route}/transfer`)
      .set('Authorization', gatewayUser)
      .send({ ...body, extra: true });
    expect(malformed.status).toBe(400);
    expect(sign).not.toHaveBeenCalled();
  });

  it('maps signing refusals to the contract', async () => {
    const cases = [
      [new ImportSourceError('upload-expired'), 409, 'import-source.upload-expired'],
      [new ImportSourceError('key-reused'), 422, 'idempotency.key-reused'],
      [new ImportSourceError('unsupported-type'), 422, 'import-source.unsupported-type'],
      [new ImportSourceUnavailable(), 503, 'storage.unavailable'],
    ] as const;
    for (const [error, status, code] of cases) {
      sign.mockRejectedValueOnce(error);
      const result = await request(app.getHttpServer())
        .post(`${route}/transfer`)
        .set('Authorization', gatewayUser)
        .send(body);
      expect(result.status).toBe(status);
      expect(result.headers['cache-control']).toBe('no-store');
      expect(result.body).toMatchObject({ code });
    }
  });

  it('accepts only the gateway user for signing and only task-service for reads and deletion', async () => {
    const server = app.getHttpServer();
    expect(
      (await request(server).post(`${route}/transfer`).set('Authorization', taskUser).send(body))
        .status,
    ).toBe(403);
    expect(
      (
        await request(server)
          .post(`${route}/transfer`)
          .set('Authorization', gatewaySystem)
          .send(body)
      ).status,
    ).toBe(403);
    expect(
      (await request(server).get(`${route}/content`).set('Authorization', gatewaySystem)).status,
    ).toBe(403);
    expect((await request(server).delete(route).set('Authorization', taskUser)).status).toBe(403);
    expect((await request(server).delete(route).set('Authorization', taskOtherSystem)).status).toBe(
      403,
    );
    expect((await request(server).get(`${route}/content`)).status).toBe(401);
    expect(sign).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });

  it('streams the verified file to task-service as an opaque binary', async () => {
    read.mockResolvedValue({ content: streamOf('Key,Summary\nCAD-482,Sprint 14\n') });

    const result = await request(app.getHttpServer())
      .get(`${route}/content`)
      .set('Authorization', taskSystem)
      .buffer(true)
      .parse((response, callback) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () => {
          callback(null, Buffer.concat(chunks));
        });
      });

    expect(result.status).toBe(200);
    expect(result.headers['content-type']).toBe('application/octet-stream');
    expect(result.headers['cache-control']).toBe('no-store');
    expect(result.headers['x-content-type-options']).toBe('nosniff');
    expect(result.headers['content-length']).toBe('30');
    expect((result.body as Buffer).toString('utf8')).toBe('Key,Summary\nCAD-482,Sprint 14\n');
    expect(read).toHaveBeenCalledExactlyOnceWith({
      organizationId,
      uploadId,
      signal: expect.any(AbortSignal) as AbortSignal,
    });
  });

  it('maps read refusals to the contract', async () => {
    const cases = [
      ['not-found', 404, 'import-source.not-found'],
      ['upload-not-ready', 409, 'import-source.upload-not-ready'],
      ['upload-metadata-mismatch', 409, 'import-source.upload-metadata-mismatch'],
    ] as const;
    for (const [reason, status, code] of cases) {
      read.mockRejectedValueOnce(new ImportSourceError(reason));
      const result = await request(app.getHttpServer())
        .get(`${route}/content`)
        .set('Authorization', taskSystem);
      expect(result.status).toBe(status);
      expect(result.body).toMatchObject({ code });
    }
  });

  it('deletes with 204 whether or not the source existed', async () => {
    for (const found of [true, false]) {
      remove.mockResolvedValueOnce({ found });
      const result = await request(app.getHttpServer())
        .delete(route)
        .set('Authorization', taskSystem);
      expect(result.status).toBe(204);
      expect(result.headers['cache-control']).toBe('no-store');
    }
    expect(remove).toHaveBeenLastCalledWith({
      organizationId,
      uploadId,
      signal: expect.any(AbortSignal) as AbortSignal,
    });
  });

  it('answers 503 on every route while the imports switch is off', async () => {
    config.STORAGE_IMPORTS_ENABLED = false;
    const server = app.getHttpServer();
    const results = [
      await request(server).post(`${route}/transfer`).set('Authorization', gatewayUser).send(body),
      await request(server).get(`${route}/content`).set('Authorization', taskSystem),
      await request(server).delete(route).set('Authorization', taskSystem),
    ];

    expect(results.map(({ status }) => status)).toEqual([503, 503, 503]);
    expect(results.map(({ body: problem }) => (problem as { code: string }).code)).toEqual([
      'storage.unavailable',
      'storage.unavailable',
      'storage.unavailable',
    ]);
    expect(sign).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });
});
