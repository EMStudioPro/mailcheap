import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { getResendWireKinds, isResendWireKind } from "../lib/config.js";
import { SEND_OUTCOMES } from "../lib/email-provider/outcomes.js";
import { getIdempotencyKey, normalizeResendEvent, readResendRefusal, signResendWebhook, toResendEmail, verifyResendSignature } from "../lib/resend-wire-rules.js";
import { activate, as, callApi, catchRedirect, form, platformEmails, signIn, startTestApp, withEnv } from "./helpers/app.mjs";
import { flushAfter } from "./stubs/next-server.mjs";
import { sent as sesEmails } from "./stubs/ses.mjs";

// Fork (FORK.md): the kinds of email RESEND_WIRE_KINDS names leave through Resend, the rest through the email provider.
const SECRET = `whsec_${Buffer.from("a signing secret of 32 bytes long!").toString("base64")}`;
const WIRE = { RESEND_WIRE_API_KEY: "re_test_wire", RESEND_WIRE_KINDS: "welcome, automation", RESEND_WIRE_WEBHOOK_SECRET: SECRET };
const MESSAGE = { _id: "64b000000000000000000001", accountId: "64a000000000000000000001", kind: "welcome" };
let app;
let m;
let user;

test("Fork: the wire's kinds are the ones named, all of them for all, and none without its key", () => {
	assert.deepEqual(getResendWireKinds({}), []);
	assert.deepEqual(getResendWireKinds({ RESEND_WIRE_KINDS: "all" }), [], "no key, no wire");
	assert.deepEqual(getResendWireKinds({ RESEND_WIRE_API_KEY: "re_x", RESEND_WIRE_KINDS: " Welcome,automation , nonsense" }), ["welcome", "automation"]);
	assert.equal(getResendWireKinds({ RESEND_WIRE_API_KEY: "re_x", RESEND_WIRE_KINDS: "all" }).length, 6);
	assert.equal(isResendWireKind("campaign", { RESEND_WIRE_API_KEY: "re_x", RESEND_WIRE_KINDS: "welcome" }), false);
	assert.equal(isResendWireKind("welcome", { RESEND_WIRE_API_KEY: "re_x", RESEND_WIRE_KINDS: "welcome" }), true);
});

test("Fork: an email becomes Resend's request with its headers kept and its message and account in tags", () => {
	const email = { from: "News <hello@news.example>", to: "reader@inbox.example", replyTo: "owner@news.example", subject: "Welcome", html: "<p>Hi</p>", text: "Hi", headers: { "List-Unsubscribe": "<https://news.example/u/x>" } };
	const body = toResendEmail({ message: { ...MESSAGE, campaignId: "64c000000000000000000001" }, email });
	assert.deepEqual(body, {
		from: "News <hello@news.example>",
		to: ["reader@inbox.example"],
		subject: "Welcome",
		html: "<p>Hi</p>",
		text: "Hi",
		reply_to: "owner@news.example",
		headers: { "List-Unsubscribe": "<https://news.example/u/x>" },
		tags: [
			{ name: "message_id", value: MESSAGE._id },
			{ name: "account_id", value: MESSAGE.accountId },
			{ name: "kind", value: "welcome" },
			{ name: "campaign_id", value: "64c000000000000000000001" },
		],
	});
	assert.equal("html" in toResendEmail({ message: MESSAGE, email: { ...email, html: "" } }), false, "a plain email has no HTML part");
	assert.equal(getIdempotencyKey(MESSAGE), `mailcheap-message/${MESSAGE._id}`);
});

test("Fork: a refusal that sent nothing falls back, a busy or silent Resend goes again, a key already used counts as sent", () => {
	const read = (status, name, retryAfter) => readResendRefusal({ status, answer: { name, message: "why" }, retryAfter });
	for (const [status, name] of [[429, "monthly_quota_exceeded"], [429, "daily_quota_exceeded"], [401, "missing_api_key"], [403, "validation_error"], [422, "invalid_from_address"], [451, "security_error"]]) {
		assert.equal(read(status, name).error.fallback, true, `${status} ${name} goes out through the email provider`);
	}
	assert.equal(read(403, "validation_error").error.outcome, SEND_OUTCOMES.misconfigured);
	const limited = read(429, "rate_limit_exceeded", 3).error;
	assert.deepEqual([limited.outcome, limited.fallback, limited.retryAfter], [SEND_OUTCOMES.throttled, undefined, 3]);
	for (const result of [read(500, "internal_server_error"), read(0, null), read(409, "concurrent_idempotent_requests")]) {
		assert.deepEqual([result.error.outcome, result.error.fallback], [SEND_OUTCOMES.unavailable, undefined]);
	}
	assert.deepEqual(read(409, "invalid_idempotent_request"), { alreadySent: true });
});

test("Fork: Resend's events read as every provider's do, and an email of another sender on the team reads as nothing", () => {
	const tags = { message_id: MESSAGE._id, account_id: MESSAGE.accountId, kind: "welcome" };
	const data = { email_id: "re-1", to: ["Reader@Inbox.example"], subject: "Welcome", tags, headers: [{ name: "List-Unsubscribe", value: "<x>" }] };
	const delivered = normalizeResendEvent({ type: "email.delivered", created_at: "2026-01-02T03:04:05.000Z", data }, { eventId: "msg_1" });
	assert.deepEqual(
		[delivered.type, delivered.recordAs, delivered.providerMessageId, delivered.providerEventId, delivered.messageId, delivered.accountId, delivered.email],
		["delivered", "Delivery", "re-1", "msg_1", MESSAGE._id, MESSAGE.accountId, "reader@inbox.example"]
	);
	assert.equal(delivered.occurredAt.toISOString(), "2026-01-02T03:04:05.000Z");
	assert.equal("headers" in delivered.data.data, false, "the stored event keeps no header");

	const hard = normalizeResendEvent({ type: "email.bounced", data: { ...data, bounce: { type: "Permanent", subType: "NoEmail", message: "550 no such user" } } });
	assert.deepEqual([hard.type, hard.bounce, hard.undeliverable, hard.reason, hard.detail, hard.emails], ["bounce", "hard", true, "NoEmail, 550 no such user", "Permanent/NoEmail", ["reader@inbox.example"]]);
	const soft = normalizeResendEvent({ type: "email.bounced", data: { ...data, bounce: { type: "Transient", subType: "MailboxFull" } } });
	assert.deepEqual([soft.bounce, soft.undeliverable], ["soft", false]);
	// The team's own list at Resend: the email failed, and nothing is said about the contact.
	const listed = normalizeResendEvent({ type: "email.suppressed", data: { ...data, suppressed: { type: "OnAccountSuppressionList" } } });
	assert.deepEqual([listed.type, listed.bounce, listed.emails, listed.error], ["dropped", undefined, [], "On Resend's suppression list, not sent: OnAccountSuppressionList"]);
	assert.deepEqual([normalizeResendEvent({ type: "email.complained", data }).type, normalizeResendEvent({ type: "email.delivery_delayed", data }).type], ["complaint", "deferred"]);
	const failed = normalizeResendEvent({ type: "email.failed", data: { ...data, failed: { reason: "reached_daily_quota" } } });
	assert.deepEqual([failed.type, failed.error], ["dropped", "Failed at Resend: reached_daily_quota"]);
	// Tags arrive as a list too.
	assert.equal(normalizeResendEvent({ type: "email.sent", data: { ...data, tags: Object.entries(tags).map(([name, value]) => ({ name, value })) } }).messageId, MESSAGE._id);

	assert.equal(normalizeResendEvent({ type: "email.bounced", data: { ...data, tags: { email_row: "7" } } }), null, "another sender's email");
	assert.equal(normalizeResendEvent({ type: "email.bounced", data: { ...data, tags: { message_id: "not-an-id", account_id: MESSAGE.accountId } } }), null);
	assert.equal(normalizeResendEvent({ type: "email.opened", data }), null);
	assert.equal(normalizeResendEvent({ type: "domain.updated", data: {} }), null);
});

test("Fork: only Resend's own signature on the body, within five minutes, is taken", () => {
	const now = Date.UTC(2026, 0, 2);
	const timestamp = String(now / 1000);
	const body = JSON.stringify({ type: "email.delivered" });
	const signature = signResendWebhook({ secret: SECRET, id: "msg_1", timestamp, body });
	const check = (values) => verifyResendSignature({ secret: SECRET, id: "msg_1", timestamp, signature, body, now, ...values });
	assert.equal(check(), true);
	assert.equal(check({ signature: `v1,AAAA ${signature}` }), true, "any of the signatures listed");
	assert.equal(check({ body: `${body} ` }), false);
	assert.equal(check({ id: "msg_2" }), false);
	assert.equal(check({ secret: `whsec_${Buffer.from("another secret").toString("base64")}` }), false);
	assert.equal(check({ now: now + 301_000 }), false, "an old delivery replayed");
	assert.equal(check({ signature: "" }), false);
	assert.equal(check({ secret: "" }), false);
});

async function addNewsletter(owner) {
	owner.slug = owner.email.split("@")[0].replace(/[^a-z0-9]/g, "-");
	const url = await as(owner, () =>
		catchRedirect(
			m.newsletters.saveNewsletter(
				null,
				form({
					name: `${owner.slug} news`,
					slug: owner.slug,
					fromEmail: `hello@${owner.slug}.mailcheapmail.com`,
					postalAddress: "1 Main St, Paris",
					archiveEnabled: "on",
					welcomeSubject: "Welcome aboard",
					welcomeContent: "Thanks for joining.",
					welcomeEnabled: "on",
				})
			)
		)
	);
	owner.newsletterId = url.split("/").at(-1);
	owner.key = (await as(owner, () => m.apiKeys.createApiKey(null, form({ name: "Agent", level: "full" })))).key;
}

// A new subscriber through the REST API, and their welcome email's message once the signup's work is done.
async function signUp(email) {
	const response = await callApi("POST", "/api/v1/contacts", { key: user.key, body: { newsletter: user.slug, email } });
	assert.equal(response.status, 201, JSON.stringify(response.body));
	await flushAfter();
	return m.Message.findOne({ accountId: user.accountId, kind: "welcome", email }).lean();
}

function postEvent(event, { secret = SECRET, id = `msg_${Math.random().toString(36).slice(2)}` } = {}) {
	const body = JSON.stringify(event);
	const timestamp = String(Math.floor(Date.now() / 1000));
	return m.webhook.POST(
		new Request("http://localhost:3000/api/webhooks/resend", {
			method: "POST",
			headers: { "svix-id": id, "svix-timestamp": timestamp, "svix-signature": signResendWebhook({ secret, id, timestamp, body }) },
			body,
		})
	);
}

before(async () => {
	app = await startTestApp();
	m = {
		newsletters: await import("../app/(app)/newsletters/actions.js"),
		apiKeys: await import("../app/(app)/api-keys/actions.js"),
		webhook: await import("../app/api/webhooks/resend/route.js"),
		Contact: (await import("../models/Contact.js")).default,
		Message: (await import("../models/Message.js")).default,
	};
	user = await signIn("wire-owner@example.com");
	await activate(user);
	await addNewsletter(user);
});

after(() => app.stop());

test("Fork: with the wire on, a welcome leaves through Resend as the same email, and without it through the email provider", async () => {
	const [resendBefore, sesBefore] = [platformEmails.length, sesEmails.length];
	const usual = await signUp("usual@inbox.example");
	assert.equal(usual.status, "sent");
	assert.equal(usual.wire, undefined);
	assert.deepEqual([platformEmails.length, sesEmails.length], [resendBefore, sesBefore + 1], "no wire: the email provider sends it");
	const viaProvider = sesEmails.at(-1);

	const message = await withEnv(WIRE, () => signUp("wired@inbox.example"));
	assert.deepEqual([message.status, message.wire], ["sent", "resend"]);
	assert.match(message.providerMessageId, /^email_/);
	assert.deepEqual([platformEmails.length, sesEmails.length], [resendBefore + 1, sesBefore + 1], "the wire sends it, the email provider doesn't");
	const viaResend = platformEmails.at(-1);
	assert.deepEqual([viaResend.from, viaResend.to, viaResend.subject], [viaProvider.from, ["wired@inbox.example"], viaProvider.subject]);
	assert.deepEqual(Object.keys(viaResend.headers).sort(), Object.keys(viaProvider.headers).filter((name) => name !== "Feedback-ID").sort(), "its unsubscribe headers");
	assert.match(viaResend.html, new RegExp(`/o/${message._id}`), "its own open pixel");
	assert.deepEqual(viaResend.tags.slice(0, 3), [
		{ name: "message_id", value: String(message._id) },
		{ name: "account_id", value: String(user.accountId) },
		{ name: "kind", value: "welcome" },
	]);

	// A kind the wire doesn't name keeps to the email provider.
	const campaignOnly = await withEnv({ ...WIRE, RESEND_WIRE_KINDS: "campaign" }, () => signUp("other-kind@inbox.example"));
	assert.equal(campaignOnly.wire, undefined);
	assert.equal(sesEmails.length, sesBefore + 2);
});

test("Fork: what Resend says it can't take goes out through the email provider, and a Resend that doesn't answer sends by neither road", async () => {
	const realFetch = globalThis.fetch;
	const calls = [];
	let answer;
	globalThis.fetch = (input, init) => {
		if (String(input?.url ?? input) !== "https://api.resend.com/emails" || !new Headers(init.headers).get("idempotency-key")) return realFetch(input, init);
		calls.push(new Headers(init.headers).get("idempotency-key"));
		return answer();
	};
	try {
		const sesBefore = sesEmails.length;
		answer = () => Response.json({ statusCode: 429, name: "monthly_quota_exceeded", message: "You have reached your monthly email sending quota." }, { status: 429 });
		const fallen = await withEnv(WIRE, () => signUp("quota@inbox.example"));
		assert.deepEqual([fallen.status, fallen.wire, sesEmails.length], ["sent", undefined, sesBefore + 1], "the email provider sent it");
		assert.equal(sesEmails.at(-1).to, "quota@inbox.example");
		assert.deepEqual(calls, [`mailcheap-message/${fallen._id}`]);

		calls.length = 0;
		answer = () => Response.json({ statusCode: 500, name: "internal_server_error", message: "Try again." }, { status: 500 });
		const waiting = await withEnv(WIRE, () => signUp("silent@inbox.example"));
		assert.equal(sesEmails.length, sesBefore + 1, "not sent the other way: Resend may have taken it");
		assert.deepEqual(calls, [`mailcheap-message/${waiting._id}`, `mailcheap-message/${waiting._id}`], "once more under the same key");
		assert.notEqual(waiting.wire, "resend");
	} finally {
		globalThis.fetch = realFetch;
	}
});

test("Fork: the wire's events reach their own message, and nothing else's", async () => {
	const message = await withEnv(WIRE, () => signUp("events@inbox.example"));
	const tags = { message_id: String(message._id), account_id: String(user.accountId), kind: "welcome" };
	const data = { email_id: message.providerMessageId, to: ["events@inbox.example"], subject: "Welcome aboard", tags };

	assert.equal((await withEnv({ RESEND_WIRE_WEBHOOK_SECRET: "" }, () => postEvent({ type: "email.delivered", data }))).status, 503);
	await withEnv(WIRE, async () => {
		assert.equal((await postEvent({ type: "email.delivered", data }, { secret: `whsec_${Buffer.from("someone else").toString("base64")}` })).status, 401);
		assert.equal((await m.Message.findOne({ accountId: user.accountId, _id: message._id }).lean()).status, "sent", "an unsigned event changes nothing");

		const delivered = await postEvent({ type: "email.delivered", created_at: new Date().toISOString(), data });
		assert.deepEqual([delivered.status, await delivered.json()], [200, { ok: true, handled: true }]);
		const after = await m.Message.findOne({ accountId: user.accountId, _id: message._id }).lean();
		assert.equal(after.status, "delivered");
		assert.ok(after.deliveredAt);

		// Another sender on the same Resend team: its bounce of the same address is not ours.
		const foreign = await postEvent({ type: "email.bounced", data: { email_id: "re-other", to: ["events@inbox.example"], tags: { email_row: "12" }, bounce: { type: "Permanent", subType: "NoEmail" } } });
		assert.deepEqual([foreign.status, await foreign.json()], [200, { ok: true, handled: false }]);
		assert.equal((await m.Contact.findOne({ accountId: user.accountId, email: "events@inbox.example" }).lean()).status, "active");

		const bounced = await postEvent({ type: "email.bounced", data: { ...data, bounce: { type: "Permanent", subType: "NoEmail", message: "550 5.1.1 no such user" } } });
		assert.equal(bounced.status, 200);
		assert.equal((await m.Message.findOne({ accountId: user.accountId, _id: message._id }).lean()).status, "bounced");
		assert.equal((await m.Contact.findOne({ accountId: user.accountId, email: "events@inbox.example" }).lean()).status, "bounced");
	});
});
