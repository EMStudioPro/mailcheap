import assert from "node:assert/strict";
import { test } from "node:test";
import { getTrackingPlan } from "../lib/email-event-rules.js";
import { buildRecipientEmail } from "../lib/sending-rules.js";
import {
	addTracking,
	classifyFetch,
	findAddressLinks,
	getClickUrl,
	getOpenUrl,
	isLikelyScanner,
	isMachineClick,
	readClickToken,
	readOpenToken,
} from "../lib/tracking.js";

process.env.BETTER_AUTH_SECRET = "test-session-secret-with-at-least-32-characters";
process.env.APP_URL = "https://mail.example.com";

const BASE = "https://mail.example.com";
const MESSAGE_ID = "66f1a2b3c4d5e6f7a8b9c0d1";

function tokenOf(url) {
	return url.split("/").pop();
}

test("open and click links carry the message and can't be forged", () => {
	assert.equal(readOpenToken(tokenOf(getOpenUrl(BASE, MESSAGE_ID))), MESSAGE_ID);
	const openToken = tokenOf(getOpenUrl(BASE, MESSAGE_ID));
	assert.equal(readOpenToken(openToken.replace(MESSAGE_ID, "66f1a2b3c4d5e6f7a8b9c0d2")), null);

	const url = "https://example.org/?utm_source=newsletter&ref=1";
	const link = readClickToken(tokenOf(getClickUrl(BASE, MESSAGE_ID, url)));
	assert.deepEqual(link, { messageId: MESSAGE_ID, url, isSigned: true });

	const [id, signature] = tokenOf(getClickUrl(BASE, MESSAGE_ID, url)).split(".");
	const swapped = `${id}.${signature}.${Buffer.from("https://evil.example").toString("base64url")}`;
	assert.equal(readClickToken(swapped).isSigned, false, "another destination breaks the signature");
	assert.equal(readClickToken(`${id}.${signature}.${Buffer.from("javascript:alert(1)").toString("base64url")}`), null);
	assert.equal(readClickToken("not-a-token"), null);
});

test("links go through MailCheap except unsubscribe links, and the pixel comes first", () => {
	const html = [
		'<html><body style="margin:0"><p><a href="https://example.org/?a=1&amp;b=2">Example</a>',
		"<a href='https://x.com/example'>X</a>",
		'<a href="mailto:hi@example.com">Mail</a> <a href="#top">Top</a>',
		'<a href="{{unsubscribe_url}}">Unsubscribe</a>',
		'<a href="https://mail.example.com/unsubscribe?token=abc">Unsubscribe here</a></p></body></html>',
	].join("");
	const tracked = addTracking(html, { baseUrl: BASE, messageId: MESSAGE_ID });

	assert.ok(tracked.startsWith(`<html><body style="margin:0"><img src="${getOpenUrl(BASE, MESSAGE_ID)}"`));
	assert.ok(tracked.includes(`href="${getClickUrl(BASE, MESSAGE_ID, "https://example.org/?a=1&b=2")}"`));
	assert.ok(tracked.includes(`href='${getClickUrl(BASE, MESSAGE_ID, "https://x.com/example")}'`));
	assert.ok(tracked.includes('href="mailto:hi@example.com"'));
	assert.ok(tracked.includes('href="#top"'));
	assert.ok(tracked.includes('href="{{unsubscribe_url}}"'));
	assert.ok(tracked.includes('href="https://mail.example.com/unsubscribe?token=abc"'));
});

test("sent emails are tracked and keep a direct unsubscribe link", () => {
	const email = buildRecipientEmail({
		campaign: { format: "rich", subject: "Hi", html: '<p><a href="https://example.org">Example</a></p>' },
		newsletter: { _id: "74f1a2b3c4d5e6f7a8b9c0d2", name: "Field notes", fromEmail: "hi@mail.example.com" },
		contact: { _id: "64f1a2b3c4d5e6f7a8b9c0d1", email: "reader@example.com" },
		messageId: MESSAGE_ID,
	});
	assert.ok(email.html.includes(getOpenUrl(BASE, MESSAGE_ID)));
	assert.ok(email.html.includes(getClickUrl(BASE, MESSAGE_ID, "https://example.org")));
	assert.ok(email.html.includes(`href="${email.unsubscribeUrl}"`), "the footer link isn't rewritten");
	assert.ok(email.text.includes("https://example.org"), "the text part keeps the original links");
	assert.ok(!email.html.includes("{{unsubscribe_url}}"));
});

test("sent emails' links lead to their page with the newsletter's and the issue's UTM parameters", () => {
	const newsletter = { _id: "74f1a2b3c4d5e6f7a8b9c0d2", name: "Field notes", slug: "field-notes", fromEmail: "hi@mail.example.com" };
	const contact = { _id: "64f1a2b3c4d5e6f7a8b9c0d1", email: "reader@example.com", firstName: "Jane" };
	const html = '<p><a href="https://example.org/shop">Shop</a> <a href="https://example.org/?ref=partner">Partner</a></p>';
	const send = (campaign) => buildRecipientEmail({ campaign: { format: "rich", html, ...campaign }, newsletter, contact, messageId: MESSAGE_ID });

	const email = send({ subject: "Hi {{first_name|there}}, new socks" });
	const tagged = "https://example.org/shop?utm_source=field-notes&utm_medium=email&utm_campaign=hi-there-new-socks";
	assert.ok(email.html.includes(getClickUrl(BASE, MESSAGE_ID, tagged)), "the subject without the reader's name names the campaign");
	assert.ok(email.html.includes(getClickUrl(BASE, MESSAGE_ID, "https://example.org/?ref=partner")), "a link with its own query stays as written");
	assert.ok(email.text.includes(`Shop (${tagged})`));
	assert.equal(email.subject, "Hi Jane, new socks");

	const issue = send({ _id: "84f1a2b3c4d5e6f7a8b9c0d3", subject: "Anything", archiveSlug: "issue-12" });
	const url = "https://example.org/shop?utm_source=field-notes&utm_medium=email&utm_campaign=issue-12";
	assert.ok(issue.html.includes(getClickUrl(BASE, MESSAGE_ID, url)), "an issue's web page slug names the campaign");
});

test("security scanners don't count as clicks", () => {
	const sentAt = new Date("2026-10-06T10:00:00Z");
	const chrome = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/141.0 Safari/537.36";
	assert.equal(isLikelyScanner({ userAgent: chrome, sentAt, now: sentAt.getTime() + 5 * 60_000 }), false);
	assert.equal(isLikelyScanner({ userAgent: chrome, sentAt, now: sentAt.getTime() + 5_000 }), true, "too fast for a person");
	assert.equal(isLikelyScanner({ userAgent: chrome, sentAt, now: sentAt.getTime() + 90_000 }), true, "a gateway's checks take a minute or two");
	assert.equal(isLikelyScanner({ userAgent: "Mimecast Link Checker", sentAt, now: sentAt.getTime() + 600_000 }), true);
	assert.equal(isLikelyScanner({ userAgent: "", sentAt }), true);

	const deliveredAt = new Date(sentAt.getTime() + 3 * 3_600_000);
	assert.equal(isLikelyScanner({ userAgent: chrome, sentAt, deliveredAt, now: deliveredAt.getTime() + 30_000 }), true, "as it arrives, hours after it went out");
	assert.equal(isLikelyScanner({ userAgent: chrome, sentAt, deliveredAt, now: deliveredAt.getTime() + 5 * 60_000 }), false);
});

// The agents this server's own emails measured.
const AGENTS = {
	imageProxy: "Mozilla/5.0 (Windows NT 5.1; rv:11.0) Gecko Firefox/11.0 (via ggpht.com GoogleImageProxy)",
	applePrivacy: "Mozilla/5.0",
	gmailPrefetch:
		"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/42.0.2311.135 Safari/537.36 Edge/12.246",
	windows10Chrome109: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/109.0.0.0 Safari/537.36",
	windows7Chrome109: "Mozilla/5.0 (Windows NT 6.1; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/109.0.0.0 Safari/537.36",
	outlook: "Mozilla/4.0 (compatible; MSIE 7.0; Windows NT 10.0; WOW64; Trident/7.0; .NET4.0C; .NET4.0E; Microsoft Outlook 16.0.17928; ms-office; MSOffice 16)",
	iphoneMail: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148",
	androidGmail: "Mozilla/5.0 (Linux; Android 14; Pixel 8 Build/AP2A.240905.003; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/130.0.6723.107 Mobile Safari/537.36",
	asyncHttpClient: "AHC/2.1",
	oldFirefox: "Mozilla/5.0 (Windows NT 6.1; rv:6.0) Gecko/20100101 Firefox/6.0",
};

test("the pixel counts people, Apple's privacy loads and nothing else", () => {
	const deliveredAt = new Date("2026-12-08T10:00:00Z");
	const at = (ms) => ({ sentAt: new Date(deliveredAt.getTime() - 2_000), deliveredAt, now: deliveredAt.getTime() + ms });
	const classify = (userAgent, ms = 5_000) => classifyFetch({ userAgent, ...at(ms) });

	for (const agent of ["outlook", "iphoneMail", "androidGmail", "windows7Chrome109"]) assert.equal(classify(AGENTS[agent]), "person", agent);
	assert.equal(classify(AGENTS.imageProxy, 5_000), "gmail-prefetch", "Gmail's proxy loads a new email's pictures by itself, seconds after it arrives");
	assert.equal(classify(AGENTS.imageProxy, 59_000), "gmail-prefetch");
	assert.equal(classify(AGENTS.imageProxy, 61_000), "person", "a minute on, its reader opened it");
	assert.equal(classifyFetch({ userAgent: AGENTS.imageProxy, sentAt: deliveredAt, now: deliveredAt.getTime() + 5_000 }), "gmail-prefetch", "counted from when it went out until its delivery is known");
	assert.equal(classify(AGENTS.applePrivacy), "apple-privacy");
	assert.equal(classify(`  ${AGENTS.applePrivacy} `), "apple-privacy");
	assert.equal(classify(AGENTS.gmailPrefetch, 1_000), "gmail-prefetch");
	assert.equal(classify(AGENTS.gmailPrefetch, 3_600_000), "gmail-prefetch", "whenever it comes");
	for (const agent of [AGENTS.asyncHttpClient, AGENTS.oldFirefox, "", null, "Mimecast Link Checker", "python-requests/2.32"]) {
		assert.equal(classify(agent), "scanner", String(agent));
	}
	assert.equal(classify(AGENTS.windows10Chrome109, 5_000), "scanner", "Microsoft's scanner at a school, as the email arrives");
	assert.equal(classify(AGENTS.windows10Chrome109, 10 * 60_000), "person", "a reader still on Chrome 109, later on");
	assert.equal(classify(AGENTS.windows10Chrome109.replace("Chrome/109.0.0.0", "Chrome/142.0.0.0")), "person");
	assert.doesNotMatch(AGENTS.imageProxy, /Firefox\/[1-9]\./, "the image proxy's Firefox/11.0 isn't an old Firefox");
});

test("a click in the first ten minutes of an email a scanner touched is a machine's, and so is one no person's browser makes", () => {
	const deliveredAt = new Date("2026-12-08T10:00:00Z");
	const scannedAt = new Date(deliveredAt.getTime() + 3_000);
	const chrome = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";
	const clickAt = (minutes, fields = {}) =>
		isMachineClick({ userAgent: chrome, sentAt: deliveredAt, deliveredAt, now: deliveredAt.getTime() + minutes * 60_000, ...fields });

	assert.equal(clickAt(5, { scannedAt }), true);
	assert.equal(clickAt(9.9, { scannedAt }), true);
	assert.equal(clickAt(11, { scannedAt }), false, "counted from its arrival, not from the scan");
	assert.equal(clickAt(5), false, "an email no scanner touched");
	assert.equal(clickAt(5, { userAgent: AGENTS.applePrivacy }), true, "a bare Mozilla/5.0 is a script");
	assert.equal(clickAt(60, { userAgent: AGENTS.asyncHttpClient }), true);
	assert.equal(clickAt(60, { userAgent: AGENTS.gmailPrefetch }), true);
});

test("a link whose words are a web address goes out as written: the reader sees where it leads", () => {
	const story = '<a href="https://example.org/story">The story</a>';
	const addresses = [
		'<a href="https://www.example.org/?utm_source=news">www.example.org</a>',
		'<a href="https://example.org">https://example.org</a>',
		'<a style="color:#111" href="https://example.org/page"><span style="color:red">example.org</span><strong>/page</strong></a>',
		'<a href="https://example.org">example&#46;org</a>',
		'<a href="https://example.org">&nbsp;Example.org&nbsp;</a>',
		'<a href="https://shop.example.co.uk">shop.example.co.uk</a>',
	];
	const others = [
		'<a href="https://example.org"><img src="https://example.org/a.png" alt="example.org"></a>',
		'<a class="button" href="https://example.org">Set up your classes</a>',
		'<a href="https://example.org">Visit example.org</a>',
		'<a href="https://nodejs.org">Node.js</a>',
		'<a href="https://example.org/a">index.html</a>',
	];
	const html = `<p>${[story, ...addresses, ...others].join(" ")}</p>`;
	const tracked = addTracking(html, { baseUrl: BASE, messageId: MESSAGE_ID });
	for (const link of addresses) assert.ok(tracked.includes(link), link);
	for (const link of [story, ...others]) assert.ok(!tracked.includes(link), link);
	assert.equal([...tracked.matchAll(/\/c\/[^"]+"/g)].length, 1 + others.length);

	const unclosed = '<p><a href="https://example.org">example.org</p>';
	assert.ok(!addTracking(unclosed, { baseUrl: BASE, messageId: MESSAGE_ID }).includes('href="https://example.org"'), "one left open stays tracked");
	const nested = '<a href="https://example.org"><a href="https://example.org/inner">example.org</a>';
	assert.deepEqual([...findAddressLinks(nested)], [0], "a link written inside another (which HTML doesn't allow) is read as the outer one's words");
	assert.deepEqual([...findAddressLinks(`x<a href="https://example.org">${"<b>".repeat(1_000)}example.org</a>`)], [], "a link too long to read");
});

test("sent emails send a link whose words are its address straight there, with the UTM parameters", () => {
	const email = buildRecipientEmail({
		campaign: { format: "rich", subject: "Hi", html: '<p>Milo<br><a href="https://www.example.org">www.example.org</a></p>' },
		newsletter: { _id: "74f1a2b3c4d5e6f7a8b9c0d2", name: "Field notes", slug: "field-notes", fromEmail: "hi@mail.example.com" },
		contact: { _id: "64f1a2b3c4d5e6f7a8b9c0d1", email: "reader@example.com" },
		messageId: MESSAGE_ID,
	});
	assert.ok(email.html.includes('href="https://www.example.org?utm_source=field-notes&amp;utm_medium=email&amp;utm_campaign=hi"'), email.html);
	assert.ok(email.html.includes(getOpenUrl(BASE, MESSAGE_ID)), "the email is still tracked");
});

test("tracked clicks also count as opens", () => {
	const at = new Date("2026-10-06T10:05:00Z");
	assert.deepEqual(getTrackingPlan("Open", at).firsts.map(({ field }) => field), ["openedAt"]);
	const click = getTrackingPlan("Click", at);
	assert.deepEqual(click.firsts.map(({ field }) => field), ["openedAt", "clickedAt"]);
	assert.deepEqual(click.engagement, { lastOpenAt: at, lastClickAt: at });
});
