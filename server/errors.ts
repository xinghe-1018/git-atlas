export class HttpError extends Error {
  status: number;
  code?: string;
  detail?: string;
  command?: string;
  constructor(status: number, message: string, opts: { code?: string; detail?: string; command?: string } = {}) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = opts.code;
    this.detail = opts.detail;
    this.command = opts.command;
  }
}

export function badRequest(message: string, detail?: string): HttpError {
  return new HttpError(400, message, { code: 'BAD_REQUEST', detail });
}

export function notFound(message: string): HttpError {
  return new HttpError(404, message, { code: 'NOT_FOUND' });
}

export function firstLine(text: string): string {
  const line = text.split(/\r?\n/).map((l) => l.trim()).find((l) => l.length > 0);
  return line || 'git 执行失败';
}
