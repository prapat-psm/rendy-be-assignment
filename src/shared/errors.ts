export type ErrorCode = 'BAD_REQUEST' | 'FORBIDDEN' | 'NOT_FOUND' | 'CONFLICT';

/**
 * The only error the api layer lets through to a caller. `CONFLICT` means the request was valid but no longer fits the
 * current state (somebody else got there first, or the booking moved on); the client should reload and decide again.
 * `FORBIDDEN` means this caller may never do this.
 */
export class AppError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'AppError';
  }
}

export const badRequest = (message: string): never => {
  throw new AppError('BAD_REQUEST', message);
};
export const forbidden = (message: string): never => {
  throw new AppError('FORBIDDEN', message);
};
export const notFound = (message: string): never => {
  throw new AppError('NOT_FOUND', message);
};
export const conflict = (message: string): never => {
  throw new AppError('CONFLICT', message);
};

export const isAppError = (err: unknown, code?: ErrorCode): err is AppError =>
  err instanceof AppError && (code === undefined || err.code === code);
