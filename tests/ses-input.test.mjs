import assert from "node:assert/strict";
import { test } from "node:test";

// The real lib/ses.js, as tests/ses-credentials.test.mjs loads it: only its request builder runs, nothing reaches AWS.
for (const key of ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "AWS_PROFILE", "SES_ACCESS_KEY_ID", "SES_SECRET_ACCESS_KEY"]) {
	delete process.env[key];
}
const { toSendEmailInput } = await import("../lib/ses.js");

const email = {
	from: '"Jane" <jane@example.net>',
	to: "reader@example.org",
	replyTo: "jane@example.net",
	subject: "Hello",
	text: "Hello",
	headers: { "Feedback-ID": "a:b:c:d" },
	tags: [{ name: "kind", value: "welcome" }],
	tenantName: "mc-test",
	configurationSet: "mc-test",
};

test("an email goes to SES with its HTML and text parts, and a personal one with its text alone", () => {
	const designed = toSendEmailInput({ ...email, html: "<p>Hello</p>" }).Content.Simple;
	assert.deepEqual(designed.Body, { Html: { Data: "<p>Hello</p>", Charset: "UTF-8" }, Text: { Data: "Hello", Charset: "UTF-8" } });
	assert.deepEqual(designed.Headers, [{ Name: "Feedback-ID", Value: "a:b:c:d" }]);

	const personal = toSendEmailInput({ ...email, html: null });
	assert.deepEqual(personal.Content.Simple.Body, { Text: { Data: "Hello", Charset: "UTF-8" } });
	assert.deepEqual(personal.Destination, { ToAddresses: ["reader@example.org"] });
	assert.deepEqual(personal.ReplyToAddresses, ["jane@example.net"]);
	assert.equal(personal.TenantName, "mc-test");
	assert.deepEqual(personal.EmailTags, [{ Name: "kind", Value: "welcome" }]);
});
