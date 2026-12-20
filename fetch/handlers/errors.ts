// errors.ts — shared error type for the fetch pipeline; leaf module.

/** FetchError carries the HTTP status when the failure IS an HTTP status —
 * callers branch on it (Wayback fallback in default.ts, curl rescue in
 * fetch.ts) instead of parsing messages. */
export class FetchError extends Error {
  status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.status = status;
  }
}
