import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { SignJWT } from "jose";
import mongoose from "mongoose";
import { as, startTestApp, withEnv } from "./helpers/app.mjs";

// This fork's single sign-on (lib/sso.js, FORK.md): the owner's other app hands the browser a one-use pass, and a pass
// that checks out signs in the first ADMIN_EMAILS address. A self-hosted server, as the fork runs.
const SECRET = "test-sso-secret-shared-with-the-other-app-0123456789";
const LOGIN_URL = "https://portfolio.example.com/sso/mail";
const SSO = { SSO_SECRET: SECRET, SSO_LOGIN_URL: LOGIN_URL };
const OWNER = "owner@example.com";

let app;
let m;

function mint({ secret = SECRET, audience = "mailcheap", issuer = "mailcheap-sso", subject = "owner", id = randomUUID(), issuedAt = Math.floor(Date.now() / 1000), lifetime = 60 } = {}) {
	const pass = new SignJWT({}).setProtectedHeader({ alg: "HS256" }).setIssuedAt(issuedAt).setExpirationTime(issuedAt + lifetime);
	if (audience) pass.setAudience(audience);
	if (issuer) pass.setIssuer(issuer);
	if (subject) pass.setSubject(subject);
	if (id) pass.setJti(id);
	return pass.sign(new TextEncoder().encode(secret));
}

// The browser arriving from the other app with a pass.
async function arrive(token, visitor = { jar: new Map(), ip: "198.51.100.40" }) {
	const url = new URL("http://localhost:3000/api/auth/sso/callback");
	if (token !== undefined) url.searchParams.set("token", token);
	const response = await as(visitor, () => m.authRoute.GET(new Request(url)));
	const location = new URL(response.headers.get("location"), "http://localhost:3000");
	const cookies = response.headers.getSetCookie().filter((line) => line.startsWith("better-auth.session_token=") && !line.startsWith("better-auth.session_token=;"));
	// The browser keeps what the redirect set.
	for (const line of response.headers.getSetCookie()) {
		const [pair] = line.split(";");
		visitor.jar.set(pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1));
	}
	return { status: response.status, path: location.pathname, error: location.searchParams.get("error"), isSignedIn: cookies.length > 0, visitor };
}

function visit(path, { cookie } = {}) {
	const request = new m.NextRequest(new URL(path, "http://localhost:3000"), { headers: { host: "localhost:3000", ...(cookie && { cookie }) } });
	return m.proxy(request);
}

function countSessions() {
	return mongoose.connection.db.collection("sessions").countDocuments({});
}

const REFUSED = { status: 302, path: "/signin", error: "sso_failed", isSignedIn: false };

before(async () => {
	app = await startTestApp({
		MAILCHEAP_CLOUD: "",
		STRIPE_SECRET_KEY: "",
		STRIPE_WEBHOOK_SECRET: "",
		SHARED_DOMAIN: "",
		ADMIN_EMAILS: `${OWNER}, second@example.com`,
		ALLOWED_EMAILS: "",
		EMAIL_FROM: "MailCheap <login@mail.example.com>",
		SSO_SECRET: "",
		SSO_LOGIN_URL: "",
	});
	m = {
		auth: await import("../lib/auth.js"),
		rules: await import("../lib/sso-rules.js"),
		authRoute: await import("../app/api/auth/[...all]/route.js"),
		proxy: (await import("../proxy.js")).proxy,
		NextRequest: (await import("next/server")).NextRequest,
		Account: (await import("../models/Account.js")).default,
	};
});

after(() => app?.stop());

describe("single sign-on is off without its secret", () => {
	test("a signed-out visitor goes to /signin as on any self-hosted server, and no pass signs in", async () => {
		assert.equal((await visit("/")).headers.get("location"), "http://localhost:3000/signin");
		assert.equal((await visit("/contacts?tag=a")).headers.get("location"), "http://localhost:3000/signin?next=%2Fcontacts%3Ftag%3Da");
		assert.deepEqual({ ...(await arrive(await mint())), visitor: undefined }, { ...REFUSED, visitor: undefined });
		assert.equal(await countSessions(), 0);
	});

	test("a secret too short to be one, or a login address that isn't https, leaves it off", async () => {
		assert.equal(m.rules.getSsoLoginUrl({ SSO_SECRET: "short", SSO_LOGIN_URL: LOGIN_URL }), null);
		assert.equal(m.rules.getSsoLoginUrl({ SSO_SECRET: SECRET, SSO_LOGIN_URL: "http://portfolio.example.com/sso/mail" }), null);
		assert.equal(m.rules.getSsoLoginUrl({ SSO_SECRET: SECRET, SSO_LOGIN_URL: "javascript:alert(1)" }), null);
		assert.equal(m.rules.getSsoLoginUrl({ SSO_SECRET: SECRET, SSO_LOGIN_URL: "not a url" }), null);
		assert.equal(m.rules.getSsoLoginUrl({ SSO_SECRET: SECRET }), null);
		assert.equal(m.rules.getSsoLoginUrl({ SSO_SECRET: SECRET, SSO_LOGIN_URL: "http://localhost:3003/sso/mail" }), "http://localhost:3003/sso/mail");
		assert.equal(m.rules.getSsoLoginUrl(SSO), LOGIN_URL);
	});
});

describe("single sign-on", () => {
	test("a signed-out visitor is sent to the other app; the API, the sign-in page and public pages are as before", () =>
		withEnv(SSO, async () => {
			for (const path of ["/", "/contacts?tag=a", "/admin"]) {
				const response = await visit(path);
				assert.equal(response.status, 307, path);
				assert.equal(response.headers.get("location"), LOGIN_URL, path);
			}
			assert.equal((await visit("/api/contacts")).status, 401);
			for (const path of ["/signin", "/api/auth/sso/callback", "/unsubscribe", "/api/v1/contacts", "/api/webhooks/resend", "/api/cron/hourly"]) {
				assert.equal((await visit(path)).headers.get("x-middleware-next"), "1", path);
			}
			assert.equal((await visit("/", { cookie: "better-auth.session_token=anything" })).headers.get("x-middleware-next"), "1");
		}));

	test("a pass signs in the first admin, with the account an emailed code would have opened", () =>
		withEnv(SSO, async () => {
			const arrived = await arrive(await mint());
			assert.deepEqual({ ...arrived, visitor: undefined }, { status: 302, path: "/", error: null, isSignedIn: true, visitor: undefined });
			const session = await as(arrived.visitor, () => m.auth.getSession());
			assert.equal(session.user.email, OWNER);
			assert.equal(session.user.emailVerified, true);
			assert.equal(m.auth.isAdmin(session.user), true);
			const user = await mongoose.connection.db.collection("users").findOne({ email: OWNER });
			assert.ok(await m.Account.exists({ ownerId: user._id }), "the account comes with the user");

			// The owner again, another day: the same user, never a second one.
			assert.equal((await arrive(await mint())).isSignedIn, true);
			assert.equal(await mongoose.connection.db.collection("users").countDocuments({}), 1);
		}));

	test("a pass works once", () =>
		withEnv(SSO, async () => {
			const token = await mint();
			const sessions = await countSessions();
			assert.equal((await arrive(token)).isSignedIn, true);
			assert.deepEqual({ ...(await arrive(token)), visitor: undefined }, { ...REFUSED, visitor: undefined });
			assert.equal(await countSessions(), sessions + 1);
		}));

	test("a pass that is old, forged, for someone else or missing a part signs nobody in", () =>
		withEnv(SSO, async () => {
			const sessions = await countSessions();
			const now = Math.floor(Date.now() / 1000);
			const unsigned = [{ alg: "none", typ: "JWT" }, { aud: "mailcheap", iss: "mailcheap-sso", sub: "owner", jti: randomUUID(), iat: now, exp: now + 60 }]
				.map((part) => Buffer.from(JSON.stringify(part)).toString("base64url"))
				.join(".");
			const passes = {
				"no pass": undefined,
				"not a pass": "hello",
				"signed by nobody": `${unsigned}.`,
				"another secret": await mint({ secret: "another-secret-of-the-right-length-0123456789" }),
				"this server's own secret": await mint({ secret: process.env.BETTER_AUTH_SECRET }),
				expired: await mint({ issuedAt: now - 600 }),
				"alive, but minted too long ago": await mint({ issuedAt: now - 600, lifetime: 3600 }),
				"another audience": await mint({ audience: "portfolio" }),
				"no audience": await mint({ audience: null }),
				"another issuer": await mint({ issuer: "someone-else" }),
				"another subject": await mint({ subject: "second@example.com" }),
				"no id": await mint({ id: null }),
				"an id that isn't one": await mint({ id: "x" }),
			};
			for (const [name, token] of Object.entries(passes)) {
				assert.deepEqual({ ...(await arrive(token)), visitor: undefined }, { ...REFUSED, visitor: undefined }, name);
			}
			assert.equal(await countSessions(), sessions, "no session was opened");
		}));

	test("with no admin on the server, a good pass signs nobody in", () =>
		withEnv({ ...SSO, ADMIN_EMAILS: "" }, async () => {
			assert.deepEqual({ ...(await arrive(await mint())), visitor: undefined }, { ...REFUSED, visitor: undefined });
		}));

	test("the sign-in page says what happened, in its own words", () => {
		assert.equal(m.auth.getSignupError("sso_failed"), m.rules.SSO_FAILED_MESSAGE);
	});
});
