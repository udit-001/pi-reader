import { fetch as undiciFetch } from "undici";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { htmlToMarkdown } from "./html.ts";
import { loadConfig } from "../../config.ts";
import { curlGetText } from "../curl-fetch.ts";
import { FetchError } from "./errors.ts";
import { MAX_REDIRECTS, redirectTarget, assertPublicTarget, guardedDispatcher } from "./ssrf-guard.ts";

// Re-exported for the pipeline's importers — FetchError lives in errors.ts,
// the SSRF guard in ssrf-guard.ts; this module stays their single import path
// for handlers.
export { FetchError } from "./errors.ts";
export { assertPublicTarget, resolveValidatedHost, isPrivateIp, MAX_REDIRECTS, redirectTarget } from "./ssrf-guard.ts";

export type FetchMode = "light" | "full";

export interface ExecFn {
  (
    command: string,
    args: string[],
    options?: { signal?: AbortSignal; timeout?: number; cwd?: string },
  ): Promise<{ stdout: string; stderr: string; code: number | null }>;
}

export interface FetchContext {
  mode: FetchMode;
  /** Cache entry directory. Put downloaded trees under join(entryDir, "tree"). */
  entryDir: string;
  signal?: AbortSignal;
  exec?: ExecFn;
}

export interface HandlerResult {
  /** e.g. "article", "readme", "repo", "package", "search" */
  kind: string;
  title?: string;
  /** Main text, cached as content.md */
  content: string;
  /** True when files were placed under entryDir/tree (clone, package extract). */
  hasTree?: boolean;
}

export interface MagpiHandler {
  name: string;
  description: string;
  match(url: URL): boolean;
  fetch(url: URL, ctx: FetchContext): Promise<HandlerResult>;
  /**
   * Opt-in raw projection: the canonical body behind the URL, served when the
   * caller asks for mode "raw". Declare it when the site's public URL is a JS
   * shell whose data lives at an API (orcid.org). Undefined -> raw mode
   * bypasses the handler entirely and fetches the URL directly.
   */
  fetchRaw?(url: URL, ctx: FetchContext): Promise<HandlerResult>;
}

const UA = "Mozilla/5.0 (compatible; pi-reader/0.3)";
const TEXT_CAP = 5 * 1024 * 1024; // 5MB of text is already absurd for an LLM cache
const DOWNLOAD_CAP = 100 * 1024 * 1024;
const TIMEOUT_MS = 30_000;

/**
 * Ceiling for one whole fetch, by mode.
 * The per-request timeout above bounds a single call, not a handler that makes several in a row, and nothing at all bounds a dns lookup, a clone, or pdf text extraction.
 * Full mode gets the looser figure because it clones repos and unpacks archives.
 */
export const FETCH_DEADLINE_MS: Record<FetchMode, number> = { light: 90_000, full: 300_000 };


function withTimeout(signal?: AbortSignal): AbortSignal {
  const t = AbortSignal.timeout(TIMEOUT_MS);
  return signal ? AbortSignal.any([signal, t]) : t;
}

/**
 * Run `work` under a hard deadline.
 * Aborting is a request, not a guarantee: extraction and archive walks are plain cpu work that ignores the signal, so the deadline also rejects on its own and hands the caller back its turn.
 */
export function withDeadline<T>(
  ms: number,
  signal: AbortSignal | undefined,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const deadline = AbortSignal.timeout(ms);
  const scoped = signal ? AbortSignal.any([signal, deadline]) : deadline;
  return Promise.race([
    work(scoped),
    new Promise<never>((_, reject) => {
      deadline.addEventListener("abort", () =>
        reject(new FetchError(`Fetch gave up after ${Math.round(ms / 1000)}s`)),
      );
    }),
  ]);
}


/** Read a response body with a hard byte cap — unbounded res.text() is an OOM vector. */
export async function readBodyCapped(res: Response, cap: number): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
    if (total >= cap) {
      void reader.cancel().catch(() => {});
      break;
    }
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function httpGet(
  url: string,
  signal?: AbortSignal,
  headers?: Record<string, string>,
): Promise<Response> {
  let current: URL;
  try {
    current = new URL(url);
  } catch {
    throw new FetchError(`Invalid URL: ${url}`);
  }
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    // Per-hop SSRF validation: the preflight only covers the initial URL, and
    // a redirect hop to a private address must not slip through. The dispatcher
    // re-validates at connect time (guardedLookup), closing the rebinding window
    // between this preflight and the actual connection.
    await assertPublicTarget(current);
    const res = await undiciFetch(current.href, {
      signal: withTimeout(signal),
      headers: { "user-agent": UA, ...headers },
      redirect: "manual",
      dispatcher: guardedDispatcher(),
    } as Parameters<typeof undiciFetch>[1]) as unknown as Response;
    const next = redirectTarget(res, current.href);
    if (!next) return res;
    if (hop === MAX_REDIRECTS) throw new FetchError(`Too many redirects for ${url}`);
    void res.body?.cancel().catch(() => {});
    current = next;
  }
  throw new FetchError(`Too many redirects for ${url}`);
}

export async function getText(
  url: string,
  signal?: AbortSignal,
  headers?: Record<string, string>,
): Promise<{ text: string; contentType: string; finalUrl: string }> {
  const res = await httpGet(url, signal, headers);
  const len = Number(res.headers.get("content-length") ?? 0);
  if (len > TEXT_CAP) throw new FetchError(`Response too large (${len} bytes) for ${url}`);
  let text = await readBodyCapped(res, TEXT_CAP);
  return {
    text,
    contentType: res.headers.get("content-type") ?? "",
    finalUrl: res.url || url,
  };
}

export async function getJson<T = unknown>(
  url: string,
  signal?: AbortSignal,
  headers?: Record<string, string>,
): Promise<T> {
  const res = await httpGet(url, signal, { accept: "application/json", ...headers });
  return (await res.json()) as T;
}

export async function download(url: string, destFile: string, signal?: AbortSignal): Promise<void> {
  const res = await httpGet(url, signal);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.byteLength > DOWNLOAD_CAP) throw new FetchError(`Download exceeds ${DOWNLOAD_CAP} bytes`);
  writeFileSync(destFile, buf);
}

/** System bsdtar handles tar/tgz/zip on Win10+/mac/linux; saves a JS tar dep. */
export async function extractArchive(archive: string, destDir: string, exec: ExecFn, signal?: AbortSignal): Promise<void> {
  mkdirSync(destDir, { recursive: true });
  const r = await exec("tar", ["-xf", archive, "-C", destDir], { signal, timeout: 60_000 });
  if (r.code !== 0) throw new FetchError(`Archive extraction failed: ${r.stderr.slice(0, 300)}`);
}

const SKIP_DIRS = new Set([".git", "node_modules", "__pycache__", ".venv", "target", "dist", "build"]);

export interface TreeSummary {
  fileCount: number;
  listing: string;
  readme?: string;
}

/** Walk a downloaded tree: find a README and produce a capped file listing. */
export function summarizeTree(dir: string, maxFiles = 400): TreeSummary {
  const files: string[] = [];
  let readmePath: string | undefined;
  const walk = (d: string, rel: string) => {
    if (files.length >= maxFiles) return;
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (files.length >= maxFiles) return;
      const relPath = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) walk(join(d, e.name), relPath);
      } else {
        files.push(relPath);
        if (!readmePath && /^readme(\.(md|rst|txt|markdown))?$/i.test(e.name)) {
          readmePath = join(d, e.name);
        }
      }
    }
  };
  walk(dir, "");
  let readme: string | undefined;
  if (readmePath) {
    try {
      readme = readFileSync(readmePath, "utf8").slice(0, TEXT_CAP);
    } catch {
      // unreadable readme; listing still useful
    }
  }
  return { fileCount: files.length, listing: files.sort().join("\n"), readme };
}

/** Shallow-clone into entryDir/tree; content = README + capped file listing. */
export async function cloneRepo(cloneUrl: string, ctx: FetchContext): Promise<HandlerResult> {
  if (!ctx.exec) throw new FetchError("exec not available");
  const treeDir = join(ctx.entryDir, "tree");
  const r = await ctx.exec("git", ["clone", "--depth", "1", cloneUrl, treeDir], {
    signal: ctx.signal,
    timeout: 120_000,
  });
  if (r.code !== 0) throw new FetchError(`git clone failed: ${r.stderr.slice(0, 300)}`);
  const tree = summarizeTree(treeDir);
  const content = [
    tree.readme ?? "(no README found)",
    `\n\n## Files (${tree.fileCount}${tree.fileCount >= 400 ? "+" : ""})\n`,
    tree.listing,
  ].join("\n");
  return { kind: "repo", content, hasTree: true };
}

export async function pdfToText(buf: ArrayBuffer): Promise<string> {
  // unpdf 1.8's bundled PDF.js calls this ES2026 API despite declaring Node >=22.
  (Math as any).sumPrecise ??= (values: Iterable<number>) => Array.from(values).reduce((sum, n) => sum + n, 0);
  const { extractText, getDocumentProxy, getResolvedPDFJS } = await import("unpdf");
  const { VerbosityLevel } = await getResolvedPDFJS();
  const pdf = await getDocumentProxy(new Uint8Array(buf), { verbosity: VerbosityLevel.ERRORS });
  const { text, totalPages } = await extractText(pdf, { mergePages: true });
  return `${text.trim()}\n\n(${totalPages} pages)`;
}

/**
 * The default fetch pipeline: GET -> (pdf ? extract : html ? readability+markdown : as-is).
 * Checks for llms.txt first: sites that publish it have already done the extraction for us.
 * Every handler is built on this via defineHandler; specialized handlers override fetch but reuse the same http/extract helpers, so the tested plumbing is shared.
 */
// ── Bot walls (HTTP-level challenge pages) ──────────────────────────────────

/** HTTP statuses worth a curl rescue with a real Chrome profile — the wall
 * check commonly fires on the request's header shape, so a retry from curl
 * passes. Shared with fetch.ts's fetchOne tier (the handlerless fallback). */
export const BLOCKED_STATUSES = new Set([401, 403, 406, 429, 503]);

/** Challenge-page markers, checked on the raw body. The Cloudflare markers
 * are tight (challenge pages only); "Just a moment" is trusted only on small
 * bodies so prose mentions cannot false-positive. */
export function looksLikeBotWall(text: string): boolean {
	if (text.includes("_cf_chl_opt") || text.includes("cdn-cgi/challenge-platform")) return true;
	return text.length < 50_000 && text.includes("Just a moment");
}

/** One local curl retry with a real Chrome profile. A rescued 200 that is not
 * itself a wall replaces the transport's body + content type; null means curl
 * is unavailable, failed, or came back blocked — the caller decides. */
async function curlRescue(url: URL, ctx: FetchContext): Promise<{ text: string; contentType: string } | null> {
	const curl = await curlGetText(url.href, { signal: ctx.signal, timeoutMs: 30_000 });
	if (curl && curl.status === 200 && curl.text.trim().length > 0 && !looksLikeBotWall(curl.text)) {
		return { text: curl.text, contentType: curl.contentType || "text/html" };
	}
	return null;
}

export const defaultFetch = async (url: URL, ctx: FetchContext): Promise<HandlerResult> => {
  const probes = ctx.mode === "full" ? ["llms-full.txt", "llms.txt"] : url.pathname === "/" ? ["llms.txt"] : [];
  for (const name of probes) {
    try {
      const r = await getText(`${url.origin}/${name}`, ctx.signal);
      if (!/html/i.test(r.contentType) && r.text.trim()) return { kind: "llms-txt", content: r.text };
    } catch {
      // site does not publish it
    }
  }

  const res = await httpGet(url.href, ctx.signal);
  let contentType = res.headers.get("content-type") ?? "";
  if (/application\/pdf/i.test(contentType) || /\.pdf$/i.test(url.pathname)) {
    const len = Number(res.headers.get("content-length") ?? 0);
    if (len > DOWNLOAD_CAP) throw new FetchError(`PDF too large (${len} bytes) for ${url.href}`);
    return { kind: "pdf", content: await pdfToText(await res.arrayBuffer()) };
  }

  // Bot walls arrive as ordinary HTTP responses — httpGet does not throw on
  // status, and no status check ever happened here, so the challenge HTML
  // sharpened into a "successful" article below (openai.com serves its
  // Cloudflare interstitial this way: header-shape-walled, 403 or 200). The
  // cure is local: one curl retry with a real Chrome profile (curl-fetch.ts,
  // same tier fetchOne uses for the handlerless path — no reader service).
  // When curl cannot beat the wall either, throw with the status so the
  // Wayback fallback in defaultHandler still applies.
  let text = res.ok ? await readBodyCapped(res, TEXT_CAP) : "";
  if (!res.ok) {
    const rescued = BLOCKED_STATUSES.has(res.status) ? await curlRescue(url, ctx) : null;
    if (!rescued) throw new FetchError(`HTTP ${res.status} for ${url.href}`, res.status);
    text = rescued.text;
    if (rescued.contentType) contentType = rescued.contentType;
  }

  if (/html/i.test(contentType) || /^\s*<(!doctype|html)/i.test(text)) {
    if (looksLikeBotWall(text)) {
      // A challenge can also sit behind a 200 (managed challenge). If the
      // blocked path above already failed the rescue, don't repeat it.
      const rescued = res.ok ? await curlRescue(url, ctx) : null;
      if (!rescued) throw new FetchError(`Bot-wall challenge page for ${url.href}`, res.ok ? 403 : res.status);
      text = rescued.text;
      if (rescued.contentType) contentType = rescued.contentType;
    }
    const page = htmlToMarkdown(text, url.href);
    return { kind: "article", title: page.title, content: page.markdown };
  }
  if (/json/i.test(contentType)) {
    try {
      return { kind: "json", content: JSON.stringify(JSON.parse(text), null, 2) };
    } catch {
      // fall through: serve raw
    }
  }
  return { kind: "text", content: text };
};

/** Handler template. Omit fetch to get the default pipeline; omit fetchRaw so raw mode fetches the URL directly. */
export function defineHandler(def: {
  name: string;
  description?: string;
  match: (url: URL) => boolean;
  fetch?: (url: URL, ctx: FetchContext) => Promise<HandlerResult>;
  fetchRaw?: (url: URL, ctx: FetchContext) => Promise<HandlerResult>;
}): MagpiHandler {
  if (!def.name || typeof def.match !== "function") {
    throw new Error("handler needs at least { name, match }");
  }
  return { description: "", fetch: defaultFetch, ...def };
}
