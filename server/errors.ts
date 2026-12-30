export interface HttpErrorOptions {
  code?: string;
  detail?: string;
  command?: string;
  [key: string]: unknown;
}

export class HttpError extends Error {
  status: number;
  code?: string;
  detail?: string;
  command?: string;
  [key: string]: unknown;
  constructor(status: number, message: string, opts: HttpErrorOptions = {}) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = opts.code;
    this.detail = opts.detail;
    this.command = opts.command;
    for (const [key, value] of Object.entries(opts)) {
      if (value !== undefined && key !== 'code' && key !== 'detail' && key !== 'command') this[key] = value;
    }
  }
}

export function badRequest(message: string, detail?: string, extra: HttpErrorOptions = {}): HttpError {
  return new HttpError(400, message, { code: 'BAD_REQUEST', detail, ...extra });
}

export function badRequestWithCode(code: string, message: string, detail?: string, extra: HttpErrorOptions = {}): HttpError {
  return new HttpError(400, message, { code, detail, ...extra });
}

export function conflict(message: string, code: string, extra: HttpErrorOptions = {}): HttpError {
  return new HttpError(409, message, { code, ...extra });
}

export function notFound(message: string, code = 'NOT_FOUND', extra: HttpErrorOptions = {}): HttpError {
  return new HttpError(404, message, { code, ...extra });
}

export function firstLine(text: string): string {
  const line = text.split(/\r?\n/).map((l) => l.trim()).find((l) => l.length > 0);
  return line || 'git 执行失败';
}