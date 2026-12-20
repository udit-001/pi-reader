// ssrf-guard.ts — connection-level policy shared by BOTH fetch transports
// (the Node/undici transport in handler.ts and the curl transport in
// curl-fetch.ts): the SSRF address guard, DNS resolution policy, and the
// redirect bound both hop loops obey. Leaf module — imports nothing from the
// rest of the fetch pipeline, so transports can sit on it without cycles.
//
// Model-supplied URLs must not reach loopback, link-local, or private-range
// addresses (cloud metadata endpoints, intranet services). The guard checks
// the scheme, the hostname, literal IPs, and DNS-resolved addresses.
// `allowPrivateNetwork` (pi-reader.json, default false) skips the
// private-address checks — the scheme check always applies.

import { lookup as lookupCb } from "node:dns";
import { lookup } from "node:dns/promises";
import { Agent } from "undici";
import { isIP } from "node:net";
import { loadConfig } from "../../config.ts";
import { FetchError } from "./errors.ts";

export const DNS_TIMEOUT_MS = 5_000;

/** dns.lookup-shaped callback function (node:dns contract; undici also passes string families). */
export type LookupFn = (
	hostname: string,
	options: { all?: boolean; family?: number | "IPv4" | "IPv6" },
	callback: (err: (Error & { code?: string }) | null, address?: unknown, family?: number) => void,
) => void;

export function isPrivateIp(ip: string): boolean {
	if (ip.startsWith("::ffff:")) ip = ip.slice(7); // v4-mapped v6
	if (isIP(ip) === 4) {
		const parts = ip.split(".").map(Number);
		const a = parts[0] ?? 0;
		const b = parts[1] ?? 0;
		return (
			a === 0 ||
			a === 10 ||
			a === 127 ||
			(a === 100 && b >= 64 && b <= 127) ||
			(a === 169 && b === 254) ||
			(a === 172 && b >= 16 && b <= 31) ||
			(a === 192 && b === 168)
		);
	}
	const low = ip.toLowerCase();
	return low === "::" || low === "::1" || /^f[cd]/.test(low) || /^fe[89ab]/.test(low);
}

/**
 * Resolve `host` once and validate every answer; returns the validated addresses.
 * Throws on loopback hostnames, private answers (unless allowed), and lookup
 * failures (fail-closed: an unvalidated host must not reach the transport).
 */
export async function resolveValidatedHost(
	url: URL,
	allowPrivateNetwork: boolean = loadConfig()?.allowPrivateNetwork === true,
): Promise<string[]> {
	const blocked = (why: string) =>
		new FetchError(`Blocked: ${why}. Set "allowPrivateNetwork": true in pi-reader.json to permit private-network fetches.`);
	const host = url.hostname.replace(/^\[|\]$/g, "");
	if (host === "localhost" || host.endsWith(".localhost")) throw blocked(`${host} is loopback`);
	if (isIP(host)) {
		if (!allowPrivateNetwork && isPrivateIp(host)) throw blocked(`${host} is a private address`);
		return [host];
	}
	let addrs: Array<{ address: string }>;
	try {
		// node's dns lookup takes no signal and can sit on a threadpool slot forever, so the preflight gets its own clock.
		addrs = await Promise.race([
			lookup(host, { all: true }),
			new Promise<never>((_, reject) => {
				setTimeout(() => reject(new Error(`dns lookup for ${host} timed out`)), DNS_TIMEOUT_MS).unref();
			}),
		]);
	} catch {
		throw new FetchError(`DNS lookup failed for ${host}. Check the URL and your network.`);
	}
	if (!allowPrivateNetwork) {
		const privateHit = addrs.find((a) => isPrivateIp(a.address));
		if (privateHit) throw blocked(`${host} resolves to a private address`);
	}
	if (addrs.length === 0) throw new FetchError(`DNS lookup returned no addresses for ${host}`);
	return addrs.map((a) => a.address);
}

/** SSRF guard preflight: throws on non-http(s) schemes and (unless allowed)
 * private targets. This is the fast-fail check; the transport enforces the
 * same rule at connect time via guardedLookup. */
export async function assertPublicTarget(
	url: URL,
	allowPrivateNetwork: boolean = loadConfig()?.allowPrivateNetwork === true,
): Promise<void> {
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		throw new FetchError(`Unsupported scheme ${url.protocol}//; only http and https are fetchable`);
	}
	if (allowPrivateNetwork) return;
	await resolveValidatedHost(url, false);
}

/**
 * Wrap a dns.lookup so no address reaches a connection unvalidated: private or
 * loopback answers reject the connect. This closes the DNS-rebinding window —
 * the transport resolves only through this function, so "check then connect"
 * is one lookup by construction and no second, unguarded resolution exists.
 */
export function guardedLookup(
	base: LookupFn,
	allowPrivateNetwork: boolean = loadConfig()?.allowPrivateNetwork === true,
): LookupFn {
	return (hostname, options, callback) => {
		base(hostname, { ...options, all: true }, (err, res) => {
			if (err) return callback(err);
			const found = (Array.isArray(res) ? res : res ? [res] : []) as Array<{ address: string; family: number }>;
			const wanted = options?.family === 4 || options?.family === "IPv4" ? 4
				: options?.family === 6 || options?.family === "IPv6" ? 6
				: 0;
			const usable = found.filter((a) => !wanted || a.family === wanted);
			if (!allowPrivateNetwork && usable.some((a) => isPrivateIp(a.address))) {
				return callback(Object.assign(
					new Error(`Blocked: ${hostname} resolves to a private address`),
					{ code: "ECONNREFUSED" },
				));
			}
			if (usable.length === 0) {
				return callback(Object.assign(new Error(`No usable address for ${hostname}`), { code: "ENOTFOUND" }));
			}
			if (options?.all) return callback(null, usable as unknown);
			return callback(null, usable[0]!.address, usable[0]!.family);
		});
	};
}

let guardedAgent: Agent | undefined;

/** Process-wide dispatcher: every fetch resolves DNS through guardedLookup. */
export function guardedDispatcher(): Agent {
	guardedAgent ??= new Agent({ connect: { lookup: guardedLookup(lookupCb as unknown as LookupFn) as never } });
	return guardedAgent;
}

export const MAX_REDIRECTS = 8;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** Resolve a redirect hop; null when the response is not a redirect or has no Location. */
export function redirectTarget(res: Response, currentUrl: string): URL | null {
	if (!REDIRECT_STATUSES.has(res.status)) return null;
	const loc = res.headers.get("location");
	if (!loc) return null;
	try {
		return new URL(loc, currentUrl);
	} catch {
		return null;
	}
}
