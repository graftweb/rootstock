import { RootstockError, ERRORS } from "@graftweb/rootstock-protocol";
import type { ErrorBody, ErrorCode } from "@graftweb/rootstock-protocol";

/** An error the gateway answered with, or one of the client's own (code E_INTERNAL, status 0 for network failures). */
export class RootstockApiError extends RootstockError {
  constructor(
    code: ErrorCode,
    message: string,
    readonly httpStatus: number,
    detail?: Record<string, unknown>,
    readonly requestId?: string,
    readonly hint?: string,
  ) {
    super(code, message, detail);
  }
}

export async function errorFrom(res: Response): Promise<RootstockApiError> {
  let body: Partial<ErrorBody> | undefined;
  try {
    body = (await res.json()) as Partial<ErrorBody>;
  } catch {
    body = undefined;
  }
  const e = body?.error;
  const code = e?.code && e.code in ERRORS ? e.code : "E_INTERNAL";
  return new RootstockApiError(code, e?.message ?? `HTTP ${res.status}`, res.status, e?.detail, e?.requestId, e?.hint);
}

export function trimUrl(url: string): string {
  return url.replace(/\/+$/, "");
}

export function seg(s: string): string {
  return encodeURIComponent(s);
}
