// Pure: single sign-on from the owner's other app (this fork's own addition, see FORK.md). No imports, so proxy.js
// reads it without loading the database or Better Auth.

// What a pass must say (lib/sso.js checks every one). The app that mints passes uses the same values.
export const SSO_AUDIENCE = "mailcheap";
export const SSO_ISSUER = "mailcheap-sso";
export const SSO_SUBJECT = "owner";
// A pass lives a minute where it's minted; a little more here covers two clocks that disagree.
export const SSO_MAX_TOKEN_AGE = "2m";

// The error code a refused pass lands on /signin with, where the emailed code still signs in.
export const SSO_FAILED = "sso_failed";
export const SSO_FAILED_MESSAGE = "The sign-in from your other app didn't go through. Sign in with a code instead.";

const MIN_SECRET_LENGTH = 32;
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

// Its own secret, never BETTER_AUTH_SECRET: shared with the app that mints passes and with nothing else.
export function getSsoSecret(env = process.env) {
	const secret = env.SSO_SECRET;
	return typeof secret === "string" && secret.length >= MIN_SECRET_LENGTH ? secret : null;
}

// Where a signed-out visitor goes to sign in, or null: single sign-on is on only with the secret and an https address
// (http on this machine, for development). Null leaves /signin as it always was.
export function getSsoLoginUrl(env = process.env) {
	if (!getSsoSecret(env) || !env.SSO_LOGIN_URL) return null;
	try {
		const url = new URL(env.SSO_LOGIN_URL);
		const isLocal = url.protocol === "http:" && LOCAL_HOSTS.has(url.hostname);
		return url.protocol === "https:" || isLocal ? url.toString() : null;
	} catch {
		return null;
	}
}

// A pass's id: random, from the app that minted it. Anything else isn't a pass.
export function isPassId(value) {
	return typeof value === "string" && /^[A-Za-z0-9_-]{16,128}$/.test(value);
}
