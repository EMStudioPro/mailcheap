import "server-only";
import { isSendingEnabled } from "@/lib/config";
import { SEND_OUTCOMES } from "@/lib/email-provider/outcomes";
import { getIdempotencyKey, readResendRefusal, toResendEmail } from "@/lib/resend-wire-rules";

// Fork (FORK.md): a second road out for the kinds of email RESEND_WIRE_KINDS names (lib/config.js isResendWireKind),
// beside the email provider. The sending domain is verified at Resend by its owner, outside this app; Resend's own
// open and click tracking stay off, since every email already carries this app's.

const API_URL = "https://api.resend.com/emails";
const TIMEOUT_MS = 15_000;
const RETRY_AFTER_MS = 1000;

// Resend allows 10 requests a second for the whole team, whatever else sends with it: this wire keeps to 2.
export const RESEND_LANE = Object.freeze({ name: "resend", rate: 2 });

async function post(body, idempotencyKey) {
	try {
		const response = await fetch(API_URL, {
			method: "POST",
			headers: {
				authorization: `Bearer ${process.env.RESEND_WIRE_API_KEY}`,
				"content-type": "application/json",
				"idempotency-key": idempotencyKey,
			},
			body: JSON.stringify(body),
			signal: AbortSignal.timeout(TIMEOUT_MS),
		});
		const answer = await response.json().catch(() => null);
		return { status: response.status, answer, retryAfter: Number(response.headers.get("retry-after")) || null };
	} catch (error) {
		return { status: 0, answer: { message: error?.message ?? "no answer" } };
	}
}

// One email through Resend. An answer that says nothing was sent and never will be throws with fallback set, and the
// email goes out through the email provider; no answer, or a server error, tries once more under the same key, then
// throws for the batch to go again later.
export async function sendResendEmail({ message, email }) {
	if (!isSendingEnabled()) throw new Error("Sending is off (SENDING_ENABLED is not true)");
	const body = toResendEmail({ message, email });
	const key = getIdempotencyKey(message);
	for (let attempt = 1; ; attempt++) {
		const result = await post(body, key);
		if (result.status >= 200 && result.status < 300 && result.answer?.id) return { providerMessageId: String(result.answer.id) };
		const refusal = readResendRefusal(result);
		if (refusal.alreadySent) return { providerMessageId: null };
		const isOutage = refusal.error.outcome === SEND_OUTCOMES.unavailable && result.status !== 409;
		if (!isOutage || attempt > 1) throw refusal.error;
		await new Promise((resolve) => setTimeout(resolve, RETRY_AFTER_MS));
	}
}
