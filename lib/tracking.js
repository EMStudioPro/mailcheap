import crypto from "node:crypto";
import { parse } from "tldts";
import { beforeLastTagEnd, decodeEntities } from "./clean-html.js";
import { getAppSecret } from "./config.js";

// Opens: a 1×1 image. Clicks: links through MailCheap that redirect to the original URL. Both carry
// the message ID and an HMAC, so they can't be forged or used to redirect anywhere else.
const SIGNATURE_LENGTH = 22;
const OPEN_TOKEN_PATTERN = /^([a-f0-9]{24})\.([A-Za-z0-9_-]{22})$/;
const CLICK_TOKEN_PATTERN = /^([a-f0-9]{24})\.([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{4,4000})$/;
const LINK_PATTERN = /(<a\b[^>]*?\shref\s*=\s*)(["'])(https?:\/\/[^"'\s]+)\2/gi;
const PIXEL_STYLE = "display:block;width:1px;height:1px;border:0;";
// On any host: each newsletter's links are on its own (lib/archive-hosts.js).
const OPEN_PIXEL_PATTERN = /<img\b[^>]*?\ssrc\s*=\s*(["'])https?:\/\/[^"'\s]+\/o\/[a-f0-9]{24}\.[A-Za-z0-9_-]{22}\1[^>]*>/gi;
const CLICK_URL_PATTERN = /https?:\/\/[^"'\s]+\/c\/([a-f0-9]{24}\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{4,4000})/g;
// Security gateways (Microsoft, Proofpoint, Mimecast…) open every link as the email arrives, which can be hours after
// it's sent when an inbox takes it slowly: most clicks in its first two minutes there open three links or more.
const SCANNER_PATTERN =
	/bot|crawl|spider|preview|scan|proofpoint|mimecast|barracuda|safelinks|python|curl|wget|java\/|okhttp|go-http|headless/i;
const SCANNER_WINDOW_MS = 120_000;
// What fetches a pixel or a link, as this server's own emails measured it (see classifyFetch).
const IMAGE_PROXY_PATTERN = /GoogleImageProxy/i;
// Gmail's image proxy also loads a new email's pictures by itself, a few seconds after it arrives. A read that follows
// loads them again (the pixel is never cached), so the proxy's load in an email's first minute is no read.
const PROXY_PREFETCH_WINDOW_MS = 60_000;
const GMAIL_PREFETCH_PATTERN = /Chrome\/42\.0\.2311\.135 .*Edge\/12\.246/;
// Scripts that check links: Java's AsyncHttpClient, and a Firefox nobody has run since 2011. GoogleImageProxy's own
// agent says Firefox/11.0, which this doesn't take.
const SCRIPT_PATTERN = /^AHC\/|Firefox\/[1-9]\./i;
// Microsoft 365's scanner at schools loads the pixel as Windows 10 Chrome 109, seconds after the email arrives. Windows
// 7 and 8.1 stayed on Chrome 109, so on those it's a reader.
const SCANNER_CHROME_PATTERN = /Windows NT 10\.0;.*\bChrome\/109\.0\.0\.0 /;
// A scanner comes back for the links minutes later, from an up-to-date Chrome.
const SCANNED_CLICK_WINDOW_MS = 10 * 60_000;
// Links whose words are a web address (findAddressLinks). Words longer than ADDRESS_TEXT_LENGTH aren't one, and a link
// whose HTML is longer than ADDRESS_HTML_LENGTH isn't read.
const ANCHOR_TAG_PATTERN = /<a\b[^>]*>/gi;
const ANCHOR_END_PATTERN = /<\/a\s*>/gi;
const ADDRESS_TEXT_PATTERN = /^(?:https?:\/\/)?((?:[a-z0-9-]+\.)+[a-z]{2,63})(?::\d{1,5})?(?:[/?#]\S*)?$/i;
const ADDRESS_TEXT_LENGTH = 300;
const ADDRESS_HTML_LENGTH = 3000;

// Rotating the secret breaks the signatures of links in already-sent emails (see readClickToken).
function getSigningKey() {
	return Buffer.from(crypto.hkdfSync("sha256", getAppSecret(), "", "mailcheap-tracking-v1", 32));
}

function sign(value) {
	return crypto.createHmac("sha256", getSigningKey()).update(value).digest("base64url").slice(0, SIGNATURE_LENGTH);
}

function isSigned(value, signature) {
	const expected = Buffer.from(sign(value));
	const provided = Buffer.from(signature);
	return expected.length === provided.length && crypto.timingSafeEqual(expected, provided);
}

function isHttpUrl(value) {
	try {
		return ["http:", "https:"].includes(new URL(value).protocol);
	} catch {
		return false;
	}
}

function isUnsubscribeUrl(value) {
	try {
		return /^\/(api\/)?unsubscribe\/?$/.test(new URL(value).pathname);
	} catch {
		return false;
	}
}

export function getOpenUrl(baseUrl, messageId) {
	const id = String(messageId).toLowerCase();
	return `${baseUrl}/o/${id}.${sign(`open:${id}`)}`;
}

export function getClickUrl(baseUrl, messageId, url) {
	const id = String(messageId).toLowerCase();
	return `${baseUrl}/c/${id}.${sign(`click:${id}:${url}`)}.${Buffer.from(url).toString("base64url")}`;
}

export function readOpenToken(token) {
	const match = OPEN_TOKEN_PATTERN.exec(String(token ?? ""));
	return match && isSigned(`open:${match[1]}`, match[2]) ? match[1] : null;
}

// A link whose signature doesn't match still decodes, so its page can be offered with a plain link.
export function readClickToken(token) {
	const match = CLICK_TOKEN_PATTERN.exec(String(token ?? ""));
	if (!match) return null;
	const url = Buffer.from(match[3], "base64url").toString("utf8");
	if (!isHttpUrl(url)) return null;
	return { messageId: match[1], url, isSigned: isSigned(`click:${match[1]}:${url}`, match[2]) };
}

// The address a link's click leads to: its href with the ampersands HTML escapes decoded.
export function decodeHref(href) {
	return href.replace(/&amp;|&#0*38;|&#x0*26;/gi, "&");
}

// Where each link whose words are a web address starts ("www.example.com", "https://example.com/page", on a domain
// ending that exists): addTracking leaves those as written. A link that reads as one site and leads through another is
// what phishing looks like to the inboxes, and its reader sees where it goes anyway. One left open, a picture and a
// button are read as other links. Linear: each link's words are read once, up to its nearest end tag, and a link
// written inside another (which HTML doesn't allow) is the outer one's words.
export function findAddressLinks(html) {
	const found = new Set();
	const ends = [...html.matchAll(ANCHOR_END_PATTERN)];
	const head = html.slice(0, html.lastIndexOf(">") + 1);
	let next = 0;
	let cursor = 0;
	for (const tag of head.matchAll(ANCHOR_TAG_PATTERN)) {
		if (tag.index < cursor) continue;
		const contentStart = tag.index + tag[0].length;
		while (next < ends.length && ends[next].index < contentStart) next += 1;
		const end = ends[next];
		if (!end) break;
		cursor = end.index;
		if (end.index - contentStart <= ADDRESS_HTML_LENGTH && isAddressText(html.slice(contentStart, end.index))) found.add(tag.index);
	}
	return found;
}

function isAddressText(inner) {
	const text = decodeEntities(beforeLastTagEnd(inner, (part) => part.replace(/<[^>]*>/g, "")))
		.replace(/\s+/g, " ")
		.trim();
	if (!text || text.length > ADDRESS_TEXT_LENGTH) return false;
	const host = ADDRESS_TEXT_PATTERN.exec(text)?.[1];
	if (!host) return false;
	const { isIcann, isPrivate } = parse(host, { allowPrivateDomains: true });
	return Boolean(isIcann || isPrivate);
}

// Unsubscribe links stay direct, as inbox providers expect, and so do links whose words are their address
// (findAddressLinks). The pixel goes first so it still loads when Gmail clips a long email.
export function addTracking(html, { baseUrl, messageId }) {
	const addressLinks = findAddressLinks(html);
	const withLinks = html.replace(LINK_PATTERN, (link, start, quote, href, offset) => {
		const url = decodeHref(href);
		if (isUnsubscribeUrl(url) || addressLinks.has(offset)) return link;
		return `${start}${quote}${getClickUrl(baseUrl, messageId, url)}${quote}`;
	});
	const pixel = `<img src="${getOpenUrl(baseUrl, messageId)}" width="1" height="1" alt="" style="${PIXEL_STYLE}">`;
	return /<body\b[^>]*>/i.test(withLinks)
		? withLinks.replace(/<body\b[^>]*>/i, (tag) => `${tag}${pixel}`)
		: `${pixel}${withLinks}`;
}

// For reading an email without being one of its readers (the admin's preview): open pixels go and tracked links point
// where they lead, so looking at it counts as no open and no click. A pasted copy of a sent email can carry them.
export function removeTracking(html) {
	return html
		.replace(OPEN_PIXEL_PATTERN, "")
		.replace(CLICK_URL_PATTERN, (_link, token) => (readClickToken(token)?.url ?? "#").replaceAll("&", "&amp;").replaceAll('"', "&quot;"));
}

function isSoonAfterArrival({ sentAt, deliveredAt, now }, windowMs) {
	const arrivedAt = deliveredAt ?? sentAt;
	return Boolean(arrivedAt) && now - new Date(arrivedAt).getTime() < windowMs;
}

// Scanners still get redirected; their visits just don't count as clicks. deliveredAt: when the inbox took it, if its
// provider said; otherwise sentAt stands for it.
export function isLikelyScanner({ userAgent, sentAt, deliveredAt = null, now = Date.now() }) {
	if (!userAgent || SCANNER_PATTERN.test(userAgent)) return true;
	return isSoonAfterArrival({ sentAt, deliveredAt, now }, SCANNER_WINDOW_MS);
}

// Who fetched the pixel or followed a link, from its user agent:
// - "person": a reader's mail app or browser, or Gmail's image proxy loading the pictures of an email its reader opened,
//   a minute or more after it arrived.
// - "apple-privacy": Apple Mail's Privacy Protection loads every email's pictures by itself, as a bare "Mozilla/5.0",
//   and hides the read that follows. It stands for that read, as in other newsletter tools.
// - "gmail-prefetch": Gmail loads the pictures of mail as it arrives, Spam included, about a second after delivery, and
//   its image proxy does within the first minute (PROXY_PREFETCH_WINDOW_MS): no one has read anything.
// - "scanner": security gateways and link-checking scripts, and Microsoft 365's scanner at schools.
// There's no time window for the pixel in a reader's own mail app: Apple and a reader on a phone load it within seconds.
export function classifyFetch({ userAgent, sentAt, deliveredAt = null, now = Date.now() }) {
	const agent = String(userAgent ?? "").trim();
	if (IMAGE_PROXY_PATTERN.test(agent)) return isSoonAfterArrival({ sentAt, deliveredAt, now }, PROXY_PREFETCH_WINDOW_MS) ? "gmail-prefetch" : "person";
	if (!agent || SCANNER_PATTERN.test(agent) || SCRIPT_PATTERN.test(agent)) return "scanner";
	if (GMAIL_PREFETCH_PATTERN.test(agent)) return "gmail-prefetch";
	if (agent === "Mozilla/5.0") return "apple-privacy";
	if (SCANNER_CHROME_PATTERN.test(agent) && isSoonAfterArrival({ sentAt, deliveredAt, now }, SCANNER_WINDOW_MS)) return "scanner";
	return "person";
}

// A click no person made, beyond those isLikelyScanner drops: one from anything classifyFetch doesn't take for a person,
// or one in the first ten minutes after delivery on an email a scanner has touched (scannedAt). Counted from delivery,
// not from the scan, so a reader's click later on always counts.
export function isMachineClick({ userAgent, sentAt, deliveredAt = null, scannedAt = null, now = Date.now() }) {
	if (classifyFetch({ userAgent, sentAt, deliveredAt, now }) !== "person") return true;
	return Boolean(scannedAt) && isSoonAfterArrival({ sentAt, deliveredAt, now }, SCANNED_CLICK_WINDOW_MS);
}
