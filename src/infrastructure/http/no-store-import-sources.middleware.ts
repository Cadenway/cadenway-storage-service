import type { NextFunction, Request, Response } from 'express';

/** Applies no-store before any authentication or validation of the import-source routes. */
export function noStoreImportSources(
  _request: Request,
  response: Response,
  next: NextFunction,
): void {
  response.setHeader('Cache-Control', 'no-store');
  next();
}
