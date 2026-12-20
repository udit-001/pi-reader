// errors.ts — the pipeline's shared error type. Leaf module: everything in
// the fetch pipeline (transport, guard, handlers, orchestrator) throws it;
// nothing here imports back into the pipeline.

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
