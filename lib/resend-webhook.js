import "server-only";
import { NextResponse } from "next/server";
import { sendAlertIfRepeated } from "@/lib/alerts";
import { handleEmailEvent } from "@/lib/email-events";
import { normalizeResendEvent, verifyResendSignature } from "@/lib/resend-wire-rules";
import { isPlainObject } from "@/lib/validation";

// Fork (FORK.md): the delivery events of the emails that left through Resend (lib/resend-wire.js), one per request.
const MAX_BODY_BYTES = 512 * 1024;

function reply(status, body) {
	return NextResponse.json(body, { status });
}

function parseJson(text) {
	try {
		return JSON.parse(text);
	} catch {
		return null;
	}
}

// /api/webhooks/resend. Checked against the raw bytes before parsing. Resend's webhooks are the whole team's: an event
// of an email this server didn't send carries no tag of ours and is acknowledged without a look at the database. An
// event of ours only ever looks inside the account its tag names, for the message its tag names. A 5xx makes Resend
// retry; every handler is safe to replay.
export async function handleResendRequest(request) {
	const secret = process.env.RESEND_WIRE_WEBHOOK_SECRET;
	if (!secret) return reply(503, { error: "Webhook is not configured" });
	const bytes = Buffer.from(await request.arrayBuffer());
	if (bytes.length > MAX_BODY_BYTES) return reply(413, { error: "Body is too large" });
	const body = bytes.toString("utf8");
	const eventId = request.headers.get("svix-id");
	const isSigned = verifyResendSignature({
		secret,
		id: eventId,
		timestamp: request.headers.get("svix-timestamp"),
		signature: request.headers.get("svix-signature"),
		body,
	});
	if (!isSigned) return reply(401, { error: "Invalid signature" });

	const raw = parseJson(body);
	if (!isPlainObject(raw)) return reply(400, { error: "Expected one event" });
	const event = normalizeResendEvent(raw, { eventId });
	if (!event) return reply(200, { ok: true, handled: false });
	try {
		const result = await handleEmailEvent(event);
		if (result.handled && !result.messageId) {
			console.warn(`[resend-webhook] ${event.recordAs} for account ${event.accountId}: no message ${event.messageId} with Resend id ${event.providerMessageId ?? "none"}`);
		}
		return reply(200, { ok: true, handled: result.handled });
	} catch (error) {
		console.error("[resend-webhook] Could not handle the event:", error);
		await sendAlertIfRepeated("resend-webhook", {
			accountId: null,
			key: "webhook-failing:resend-webhook",
			title: "Webhook failing",
			detail: `resend-webhook kept failing for over 5 minutes: ${String(error?.message ?? error).slice(0, 300)}.`,
			action: "Check the logs. Resend retries each event for about a day, and bounces and complaints go uncounted meanwhile.",
			link: "https://resend.com/webhooks",
		});
		return reply(500, { error: "Could not handle the event" });
	}
}
