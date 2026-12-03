import type { NextFunction, Request, Response } from 'express';
import { ZodError } from 'zod';
import { ApiError } from '../utils/ApiError.js';
import { reportError } from '../utils/errorTracking.js';
import { logger } from '../utils/logger.js';

const DB_UNAVAILABLE = new Set(['P1001', 'P1002', 'P1008', 'P1017', 'P2024', 'ECONNREFUSED', 'ETIMEDOUT', '57P01', '57P03', '08006', '08001']);
const DB_UNAVAILABLE_NAMES = new Set(['PrismaClientInitializationError']);

export function notFound(req: Request, _res: Response, next: NextFunction) {
  next(ApiError.notFound(`Route ${req.method} ${req.path} not found`));
}

// Turns any error into a safe, consistent response: { success: false, error: { code, message, details? } }.
// Stack traces and internal details stay in the server log.
function normalise(err: unknown): ApiError | null {
  if (err instanceof ApiError) return err;
  if (err instanceof ZodError) {
    return new ApiError(422, 'VALIDATION_ERROR', 'Request validation failed', err.issues.map((i) => ({ field: i.path.join('.'), message: i.message })));
  }
  const e = err as { code?: string; type?: string; name?: string; message?: string };
  // Prisma: a unique value already used (P2002), a referenced record missing (P2003), a record not found (P2025).
  if (e?.code === 'P2002') return ApiError.conflict('A record with these details already exists');
  if (e?.code === 'P2003') return ApiError.badRequest('A linked record does not exist');
  if (e?.code === 'P2025') return ApiError.notFound('Record not found');
  if (e?.name === 'MulterError') {
    const m = err as { code?: string };
    return m.code === 'LIMIT_FILE_SIZE' ? new ApiError(413, 'FILE_TOO_LARGE', 'The file is too large') : ApiError.badRequest('Upload one file in the "file" field');
  }
  if (e?.type === 'entity.parse.failed') return ApiError.badRequest('Malformed JSON body');
  if (e?.type === 'entity.too.large') return new ApiError(413, 'PAYLOAD_TOO_LARGE', 'Request body is too large');
  // The database cannot be reached (Prisma connection/timeout errors, or the driver's own).
  if ((e?.code && DB_UNAVAILABLE.has(e.code)) || (e?.name && DB_UNAVAILABLE_NAMES.has(e.name)) || /ECONNREFUSED|ETIMEDOUT|Connection terminated|Can't reach database server/i.test(e?.message ?? '')) {
    return new ApiError(503, 'SERVICE_UNAVAILABLE', 'The service is temporarily unavailable. Please try again shortly.');
  }
  return null;
}

// Express recognises error handlers by their four arguments.
export function errorHandler(err: unknown, req: Request, res: Response, _next: NextFunction) {
  if (res.headersSent) {
    req.socket?.destroy();
    return;
  }
  const apiError = normalise(err);
  // The request's correlation id (also in the X-Request-Id header and the server log), so a user's report can be
  // matched to the log entry.
  const requestId = (req as Request & { id?: string }).id;
  if (!apiError || apiError.statusCode >= 500) {
    (req.log ?? logger).error({ err, path: req.path, method: req.method, requestId }, apiError ? apiError.message : 'Unhandled error');
    reportError(err, { requestId, method: req.method, path: req.path });
  }
  if (!apiError) {
    res.status(500).json({ success: false, error: { code: 'INTERNAL_ERROR', message: 'Something went wrong' }, requestId });
    return;
  }
  if (apiError.statusCode === 503) res.set('Retry-After', '5');
  res.status(apiError.statusCode).json({ success: false, error: { code: apiError.code, message: apiError.message, ...(apiError.details && { details: apiError.details }) }, requestId });
}
