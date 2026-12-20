// The default handler's bot-wall gate. HTTP-level walls (openai.com via
// Cloudflare) previously sharpened the challenge HTML into a "successful"
// article — content "Enable JavaScript and cookies to continue", error null —
// which the remote fallback tier never unraveled because nothing failed.
// These tests pin the wall policy: markers are tight, walls are rescued via
// curl or refuse loudly, and a rescued body that is still a wall is not an
// article.

import { test } from "node:test";
import assert from "node:assert/strict";
import { BLOCKED_STATUSES, looksLikeBotWall } from "../fetch/handlers/handler.ts";

const CHALLENGE_HTML = `<!DOCTYPE html>
<html lang="en-US"><head><title>Attention Required</title></head><body>
<div class="h2"><span id="challenge-error-text">Enable JavaScript and cookies to continue</span>
<script>(function(){window._cf_chl_opt={cRay:"abc",cHash:"xyz"};})();</script>
<script src="/cdn-cgi/challenge-platform/h/b/orchestrate/chl_page/v1?ray=abc"></script>
</body></html>`;

test("wall: tight Cloudflare markers mark a wall regardless of body size", () => {
	assert.equal(looksLikeBotWall(CHALLENGE_HTML), true);
});

test("wall: 'Just a moment' is only trusted on small bodies", () => {
	assert.equal(looksLikeBotWall("<html><title>Just a moment</title></html>"), true);
	const huge = `<p>Just a moment</p>${"<p>filler</p>".repeat(30_000)}`;
	assert.equal(huge.length > 50_000, true);
	assert.equal(looksLikeBotWall(huge), false);
});

test("wall: ordinary article HTML is never flagged", () => {
	const article = `<!DOCTYPE html><html><head><title>My Post</title></head>
<body><article><h1>Hello</h1><p>Enable JavaScript to use the editor.</p></article></body></html>`;
	assert.equal(looksLikeBotWall(article), false);
});

test("wall: BLOCKED_STATUSES stays in sync with the two fetch tiers", () => {
	assert.deepEqual([...BLOCKED_STATUSES].sort(), [401, 403, 406, 429, 503]);
});

const live = process.env.PIWEB_LIVE_SMOKE === "1";

test(
	"live: openai.com's Cloudflare wall is cured locally by the curl rescue",
	{ skip: !live },
	async () => {
		const { fetchContent } = await import("../fetch/fetch.ts");
		const [r] = await fetchContent(["https://openai.com/index/building-codex-windows-sandbox/"], { maxChars: 2000 });
		assert.equal(r!.error, null, `fetch failed: ${r?.error}`);
		assert.match(r!.content, /sandbox/i); // real article prose, not the interstitial
		assert.ok(!/Enable JavaScript/.test(r!.content));
	},
);
