import { createHmac, timingSafeEqual } from "node:crypto";
import { SEND_OUTCOMES, providerError } from "./email-provider/outcomes.js";
import { isObjectIdString, isPlainObject, normalizeAddress } from "./validation.js";

// Fork (FORK.md): the rules of the Resend wire (lib/resend-wire.js), pure so they can be tested: the request an email
// becomes, what each refusal means, the delivery events Resend posts back and their signature.

const MAX_TAG_LENGTH = 256;
const TAG_VALUE = /^[A-Za-z0-9_-]+$/;

function toTag(name, value) {
	const text = String(value ?? "");
	return TAG_VALUE.test(text) && text.length <= MAX_TAG_LENGTH ? { name, value: text } : null;
}

// Resend returns an email's tags with every event, so a bounce or complaint always says which message and account it
// belongs to. Feedback-ID is left to Resend, which sets its own.
export function toResendEmail({ message, email }) {
	return {
		from: email.from,
		to: [email.to],
		subject: email.subject,
		...(email.html && { html: email.html }),
		text: email.text,
		...(email.replyTo && { reply_to: email.replyTo }),
		...(email.headers && Object.keys(email.headers).length > 0 && { headers: email.headers }),
		tags: [
			toTag("message_id", message._id),
			toTag("account_id", message.accountId),
			toTag("kind", message.kind),
			message.campaignId ? toTag("campaign_id", message.campaignId) : null,
		].filter(Boolean),
	};
}

// One key per message, kept by Resend for 24 hours: a batch that goes again sends nothing twice.
export function getIdempotencyKey(message) {
	return `mailcheap-message/${message._id}`;
}

const QUOTAS = new Set(["daily_quota_exceeded", "monthly_quota_exceeded"]);

// What Resend's answer to a send means. alreadySent: the key's email went out before, with other words. An error with
// fallback goes out through the email provider instead (lib/sending.js deliver): Resend can't take it, now or at all,
// and it said so before sending anything. Without fallback the same email goes again later, under the same key: Resend
// may have sent it, so no other road sends it too.
export function readResendRefusal({ status, answer, retryAfter = null }) {
	const code = typeof answer?.name === "string" ? answer.name : null;
	const words = `Resend ${status || "did not answer"}${code ? ` ${code}` : ""}: ${String(answer?.message ?? "no message").slice(0, 300)}`;
	if (status === 409 && code === "invalid_idempotent_request") return { alreadySent: true };
	if (status === 409) return { error: providerError(SEND_OUTCOMES.unavailable, words, { code }) };
	if (status === 429 && !QUOTAS.has(code)) {
		return { error: providerError(SEND_OUTCOMES.throttled, words, { code, ...(retryAfter > 0 && { retryAfter }) }) };
	}
	if (!status || status >= 500) return { error: providerError(SEND_OUTCOMES.unavailable, words, { code }) };
	const outcome = status === 429 ? SEND_OUTCOMES.throttled : status === 401 || status === 403 ? SEND_OUTCOMES.misconfigured : SEND_OUTCOMES.failed;
	return { error: providerError(outcome, words, { code, fallback: true }) };
}

const EVENTS = {
	"email.sent": { type: "sent", recordAs: "Send" },
	"email.delivered": { type: "delivered", recordAs: "Delivery" },
	"email.delivery_delayed": { type: "deferred", recordAs: "DeliveryDelay" },
	"email.bounced": { type: "bounce", recordAs: "Bounce" },
	"email.complained": { type: "complaint", recordAs: "Complaint" },
	"email.failed": { type: "dropped", recordAs: "Reject" },
	"email.suppressed": { type: "dropped", recordAs: "Reject" },
};

// A hard bounce of an address that doesn't exist, as in lib/ses-event-mapping.js: Resend passes SES's own words on.
const UNDELIVERABLE_SUBTYPES = new Set(["NoEmail", "Suppressed"]);

function readTag(tags, name) {
	const value = Array.isArray(tags) ? tags.find((tag) => tag?.name === name)?.value : isPlainObject(tags) ? tags[name] : null;
	return isObjectIdString(value) ? value.toLowerCase() : null;
}

function toDate(value) {
	const date = value ? new Date(value) : null;
	return date && Number.isFinite(date.getTime()) ? date : null;
}

function text(value) {
	const first = Array.isArray(value) ? value[0] : value;
	return typeof first === "string" && first.trim() ? first.trim() : null;
}

// Pure: one Resend event in the shape every provider's events take (lib/email-event-rules.js). Null for an event that
// isn't a delivery event, and for one of an email this server didn't send: Resend's webhooks are the whole team's, and
// only this server's emails carry its message and account tags.
export function normalizeResendEvent(raw, { eventId = null } = {}) {
	if (!isPlainObject(raw) || !Object.hasOwn(EVENTS, raw.type) || !isPlainObject(raw.data)) return null;
	const { data } = raw;
	const messageId = readTag(data.tags, "message_id");
	const accountId = readTag(data.tags, "account_id");
	if (!messageId || !accountId) return null;

	const email = normalizeAddress(Array.isArray(data.to) ? data.to[0] : data.to);
	const { headers: _headers, ...kept } = data;
	const event = {
		...EVENTS[raw.type],
		providerMessageId: text(data.email_id),
		providerEventId: eventId,
		messageId,
		accountId,
		email,
		emails: [],
		occurredAt: toDate(raw.created_at) ?? toDate(data.created_at) ?? new Date(),
		data: { ...raw, data: kept },
	};

	if (raw.type === "email.bounced") {
		const bounce = isPlainObject(data.bounce) ? data.bounce : {};
		const kind = text(bounce.type);
		const subType = text(bounce.subType);
		const isHard = kind === "Permanent" || subType === "Suppressed" || subType === "OnAccountSuppressionList";
		Object.assign(event, {
			bounce: isHard ? "hard" : "soft",
			undeliverable: kind === "Permanent" && UNDELIVERABLE_SUBTYPES.has(subType),
			reason: [subType, text(bounce.message) ?? text(bounce.diagnosticCode)].filter(Boolean).join(", ").slice(0, 500) || null,
			detail: `${kind ?? "Undetermined"}/${subType ?? "General"}`,
			emails: email ? [email] : [],
		});
	}
	// Resend keeps its own list of addresses that bounced or complained, for the whole team and whatever else it sends:
	// it sent nothing. The email failed; the contact stays as it is, since the list says nothing about this sender.
	if (raw.type === "email.suppressed") {
		const suppressed = isPlainObject(data.suppressed) ? data.suppressed : {};
		event.error = ["On Resend's suppression list, not sent", text(suppressed.type), text(suppressed.message)].filter(Boolean).join(": ").slice(0, 500);
	}
	if (raw.type === "email.complained") Object.assign(event, { feedback: null, detail: "abuse", emails: email ? [email] : [] });
	if (raw.type === "email.failed") {
		const failed = isPlainObject(data.failed) ? data.failed : {};
		event.error = `Failed at Resend: ${text(failed.reason) ?? text(failed.message) ?? "unknown"}`.slice(0, 500);
	}
	return event;
}

// Resend signs its webhooks the Svix way: HMAC-SHA256 over "id.timestamp.body" with the base64 secret after "whsec_",
// in svix-signature as one or more "v1,<base64>" separated by spaces. The timestamp, in seconds, is within 5 minutes.
const TOLERANCE_SECONDS = 300;

function getSecretBytes(secret) {
	return Buffer.from(String(secret).replace(/^whsec_/, ""), "base64");
}

export function signResendWebhook({ secret, id, timestamp, body }) {
	return `v1,${createHmac("sha256", getSecretBytes(secret)).update(`${id}.${timestamp}.${body}`).digest("base64")}`;
}

export function verifyResendSignature({ secret, id, timestamp, signature, body, now = Date.now() }) {
	if (!secret || !id || !timestamp || !signature) return false;
	const seconds = Number(timestamp);
	if (!Number.isFinite(seconds) || Math.abs(now / 1000 - seconds) > TOLERANCE_SECONDS) return false;
	const expected = Buffer.from(signResendWebhook({ secret, id, timestamp, body }).slice(3), "base64");
	return String(signature)
		.split(/\s+/)
		.some((token) => {
			const [version, value] = token.split(",");
			if (version !== "v1" || !value) return false;
			const given = Buffer.from(value, "base64");
			return given.length === expected.length && timingSafeEqual(given, expected);
		});
}
