import { SignImportSourceTransferInternalResponse } from '@cadenway/contracts/validators/internal/storage-service';
import type { SignImportSourceTransferInternalBody } from '@cadenway/contracts/validators/internal/storage-service';
import {
  DEFAULT_REQUEST_BUDGET_MS,
  InternalAccess,
  remainingBudgetMs,
} from '@cadenway/nest-common';
import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Post,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { z } from 'zod';

import { DeleteImportSource } from '../../../../application/use-cases/commands/source/delete-import-source/delete-import-source.use-case.js';
import { SignImportSourceTransfer } from '../../../../application/use-cases/commands/source/sign-import-source-transfer/sign-import-source-transfer.use-case.js';
import { ReadImportSource } from '../../../../application/use-cases/queries/source/read-import-source/read-import-source.use-case.js';
import { ImportSourceContentPath } from '../../dto/input/source/import-source-content-path.dto.js';
import { ImportSourcePath } from '../../dto/input/source/import-source-path.dto.js';
import { ImportSourceTransferPath } from '../../dto/input/source/import-source-transfer-path.dto.js';
import { answerImportSourceRefusals } from '../../errors/source/import-source.problem.js';
import { ImportSourcesEnabledGuard } from '../../guards/source/import-sources-enabled.guard.js';
import {
  importSourceReader,
  importSourceUploader,
} from '../../mappers/source/import-source-caller.mapper.js';
import { ImportSourceTransferBodyPipe } from '../../validation/source/import-source-transfer-body.pipe.js';

/** Longest time a read may take to stream its file, whatever the request budget. */
const streamBudgetMs = 60_000;

function requestSignal(): AbortSignal {
  const budget = remainingBudgetMs() ?? DEFAULT_REQUEST_BUDGET_MS;
  if (budget <= 0) {
    return AbortSignal.abort(new DOMException('The request deadline expired.', 'TimeoutError'));
  }
  return AbortSignal.timeout(Math.floor(budget));
}

/** Aborts when the caller goes away before the response ends, and after the stream budget. */
function streamSignal(response: Response): AbortSignal {
  const closed = new AbortController();
  response.once('close', () => {
    if (!response.writableFinished) closed.abort();
  });
  return AbortSignal.any([closed.signal, AbortSignal.timeout(streamBudgetMs)]);
}

/**
 * Import sources of `openapi/internal/storage-service.yaml`: the gateway signs the transfer for the
 * `user` who reserved it, and task-service alone reads and deletes the file with its own issuer
 * and system actor. Every route requires an organization and answers `no-store`. While
 * `STORAGE_IMPORTS_ENABLED` is off, every route answers `503 storage.unavailable`.
 */
@Controller('internal/v1/import-sources/:uploadId')
@InternalAccess({ organization: 'required' })
@UseGuards(ImportSourcesEnabledGuard)
export class ImportSourcesController {
  // #region Constructor
  /** Binds the three operations. */
  public constructor(
    private readonly signTransfer: SignImportSourceTransfer,
    private readonly readSource: ReadImportSource,
    private readonly deleteSource: DeleteImportSource,
  ) {}
  // #endregion

  // #region Methods
  /** Signs, or replays for the same declaration, the transfer of a reserved import file. */
  @Post('transfer')
  @HttpCode(200)
  @InternalAccess({ issuers: ['api-gateway'], actors: ['user'] })
  public async transfer(
    @Param() path: ImportSourceTransferPath,
    @Body(new ImportSourceTransferBodyPipe())
    body: z.output<typeof SignImportSourceTransferInternalBody>,
    @Res({ passthrough: true }) response: Response,
  ): Promise<z.output<typeof SignImportSourceTransferInternalResponse>> {
    const caller = importSourceUploader();
    const result = await answerImportSourceRefusals(() =>
      this.signTransfer.execute({
        ...caller,
        uploadId: path.uploadId.toLowerCase(),
        fileName: body.fileName,
        contentType: body.contentType,
        sizeBytes: body.sizeBytes,
        expiresAt: new Date(body.expiresAt),
        signal: requestSignal(),
      }),
    );
    response.setHeader('Cache-Control', 'no-store');
    return SignImportSourceTransferInternalResponse.parse(result.capability);
  }

  /** Streams the verified file exactly as uploaded. */
  @Get('content')
  @InternalAccess({ issuers: ['task-service'], actors: ['system'] })
  public async content(
    @Param() path: ImportSourceContentPath,
    @Res() response: Response,
  ): Promise<void> {
    const organizationId = importSourceReader();
    const signal = streamSignal(response);
    const { content } = await answerImportSourceRefusals(() =>
      this.readSource.execute({ organizationId, uploadId: path.uploadId.toLowerCase(), signal }),
    );
    response.status(200);
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Content-Type', 'application/octet-stream');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Content-Length', String(content.sizeBytes));
    try {
      await pipeline(Readable.from(content.chunks, { objectMode: false }), response);
    } catch {
      // The headers are sent: a failed stream can only end the connection early, which the
      // caller sees as a truncated body.
      content.cancel();
      response.destroy();
    }
  }

  /** Deletes the file and fences a transfer not yet made; an absent source answers 204 too. */
  @Delete()
  @HttpCode(204)
  @InternalAccess({ issuers: ['task-service'], actors: ['system'] })
  public async remove(
    @Param() path: ImportSourcePath,
    @Res({ passthrough: true }) response: Response,
  ): Promise<void> {
    const organizationId = importSourceReader();
    await answerImportSourceRefusals(() =>
      this.deleteSource.execute({
        organizationId,
        uploadId: path.uploadId.toLowerCase(),
        signal: requestSignal(),
      }),
    );
    response.setHeader('Cache-Control', 'no-store');
  }
  // #endregion
}
