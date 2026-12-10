import { handleResendRequest } from "@/lib/resend-webhook";

// Fork (FORK.md): deliveries, bounces and complaints of the emails that left through Resend.
export function POST(request) {
	return handleResendRequest(request);
}
