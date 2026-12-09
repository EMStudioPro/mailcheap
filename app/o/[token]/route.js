import { after } from "next/server";
import { findTrackedMessage, recordEngagement, recordScan } from "@/lib/email-events";
import { readOpenToken } from "@/lib/tracking";

// A 1×1 transparent GIF.
const PIXEL = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");
const HEADERS = { "Content-Type": "image/gif", "Cache-Control": "no-store, max-age=0" };

// The image always loads; the open is recorded after the response, so readers never wait on it. Who loaded it
// (lib/tracking.js classifyFetch) decides whether it's an open.
export async function GET(request, { params }) {
	const messageId = readOpenToken((await params).token);
	if (messageId) {
		const userAgent = request.headers.get("user-agent") ?? "";
		after(() =>
			findTrackedMessage(messageId)
				.then((message) => recordEngagement({ message, type: "Open", userAgent }))
				.catch((error) => console.error("[tracking] Open not recorded:", error))
		);
	}
	return new Response(PIXEL, { headers: HEADERS });
}

// Without its own HEAD, Next answers one with GET, and a link checker's HEAD counted as an open. A mail app showing
// the picture never sends one: it's a machine's.
export async function HEAD(_request, { params }) {
	const messageId = readOpenToken((await params).token);
	if (messageId) {
		after(() =>
			findTrackedMessage(messageId)
				.then((message) => recordScan({ message, type: "Open" }))
				.catch((error) => console.error("[tracking] Scan not recorded:", error))
		);
	}
	return new Response(null, { headers: HEADERS });
}
