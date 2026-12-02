import "server-only";
import { createAuthEndpoint } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import { jwtVerify } from "jose";
import mongoose from "mongoose";
import * as z from "zod";
import { getAdminEmails, getAppUrl } from "@/lib/config";
import { SSO_AUDIENCE, SSO_FAILED, SSO_ISSUER, SSO_MAX_TOKEN_AGE, SSO_SUBJECT, getSsoSecret, isPassId } from "@/lib/sso-rules";

// Single sign-on from the owner's other app (this fork's own addition, see FORK.md). That app, signed in as the owner,
// sends the browser to /api/auth/sso/callback with a pass: a JWT it signed a minute ago with SSO_SECRET. A pass that
// checks out signs in the first ADMIN_EMAILS address with an ordinary Better Auth session, as an emailed code would:
// the same hooks run, so the allowlist still decides (lib/auth.js). Without SSO_SECRET this route refuses everything.

const USED_PASSES = "ssoPasses";

let usedPassesIndex;

// Each pass works once: its id is kept until a little after it expires (a TTL index removes it), and a second
// insert of the same id is a replay.
async function claimPass(id, expiresAt) {
	const passes = mongoose.connection.db.collection(USED_PASSES);
	usedPassesIndex ??= passes.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }).catch((error) => {
		usedPassesIndex = undefined;
		throw error;
	});
	await usedPassesIndex;
	try {
		await passes.insertOne({ _id: id, expiresAt });
		return true;
	} catch (error) {
		if (error?.code === 11000) return false;
		throw error;
	}
}

async function readPass(token) {
	const secret = getSsoSecret();
	if (!secret || !token) return null;
	try {
		const { payload } = await jwtVerify(token, new TextEncoder().encode(secret), {
			algorithms: ["HS256"],
			audience: SSO_AUDIENCE,
			issuer: SSO_ISSUER,
			subject: SSO_SUBJECT,
			maxTokenAge: SSO_MAX_TOKEN_AGE,
			requiredClaims: ["jti", "iat", "exp"],
		});
		return isPassId(payload.jti) ? payload : null;
	} catch {
		return null;
	}
}

export function sso() {
	return {
		id: "sso",
		endpoints: {
			ssoCallback: createAuthEndpoint("/sso/callback", { method: "GET", query: z.object({ token: z.string().max(4096).optional() }) }, async (ctx) => {
				// Every refusal looks the same from outside, and lands where the emailed code still works: never a loop.
				const refused = () => ctx.redirect(new URL(`/signin?error=${SSO_FAILED}`, getAppUrl()).toString());
				const email = getAdminEmails()[0];
				const pass = await readPass(ctx.query.token);
				if (!email || !pass) throw refused();
				if (!(await claimPass(pass.jti, new Date(pass.exp * 1000 + 60_000)))) throw refused();
				const { internalAdapter } = ctx.context;
				let user = (await internalAdapter.findUserByEmail(email))?.user;
				user ??= await internalAdapter.createUser({ email, emailVerified: true, name: "" });
				const session = user ? await internalAdapter.createSession(user.id) : null;
				if (!session) throw refused();
				await setSessionCookie(ctx, { session, user });
				throw ctx.redirect(new URL("/", getAppUrl()).toString());
			}),
		},
	};
}
