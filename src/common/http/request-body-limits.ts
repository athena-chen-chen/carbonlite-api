import { HttpStatus, INestApplication } from '@nestjs/common';
import { json, NextFunction, Request, RequestHandler, Response } from 'express';

/**
 * Express's default JSON body limit (100 kB) stays in force for every route except
 * the spreadsheet review-rows save, which sends every row of one import in a single
 * request. A valid 500-row import (the default row quota) is about 0.8 MB, so this
 * route accepts up to 2 MiB. The row quota itself is still enforced by the service
 * (`IMPORT_ROW_QUOTA_EXCEEDED`); this limit only bounds the request size.
 */
export const SPREADSHEET_REVIEW_ROWS_PATH = '/api/spreadsheet-import/review-rows';
export const SPREADSHEET_REVIEW_ROWS_JSON_LIMIT = '2mb';

/**
 * Must be registered before Nest's own body parsers (that is, in `main.ts` before
 * `app.listen()`). The handler is deliberately not named `jsonParser`: Nest skips its
 * global JSON parser when a middleware with that name is already registered.
 */
export function spreadsheetReviewRowsBodyParser(): RequestHandler {
  const parser = json({ limit: SPREADSHEET_REVIEW_ROWS_JSON_LIMIT });
  return function spreadsheetReviewRowsJsonBody(req: Request, res: Response, next: NextFunction) {
    if (req.method !== 'POST') {
      next();
      return;
    }
    parser(req, res, next);
  };
}

/** body-parser marks a body over its limit with this error type and status 413. */
export function isRequestBodyTooLargeError(exception: unknown): boolean {
  if (!exception || typeof exception !== 'object') return false;
  const candidate = exception as { type?: unknown; status?: unknown };
  return (
    candidate.type === 'entity.too.large' &&
    candidate.status === HttpStatus.PAYLOAD_TOO_LARGE
  );
}

/** Registers the route-scoped parser. Call before `app.init()` / `app.listen()`. */
export function configureRequestBodyLimits(app: INestApplication): void {
  app.use(SPREADSHEET_REVIEW_ROWS_PATH, spreadsheetReviewRowsBodyParser());
}
