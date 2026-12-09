import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { activate, as, callApi, catchRedirect, form, signIn, startTestApp } from "./helpers/app.mjs";
import { NOTICE_STATUSES, isNotice, leadsToNotice, startsWithNotice } from "../lib/automation-rules.js";
import { isBulkKind, isBulkMessage } from "../lib/email-provider/postshiba-rules.js";
import { getLaneKind } from "../lib/sending-rules.js";
import { createUnsubscribeToken } from "../lib/unsubscribe.js";
import { flushAfter } from "./stubs/next-server.mjs";
import { sent as sesEmails } from "./stubs/ses.mjs";

// A service notice is an email step about the person's own account, like a trial about to end. Unsubscribed and dormant
// contacts get it too, and nothing else of its automation; bounced and complained contacts and suppressed addresses
// never do. It goes off the bulk lane, whatever the reader, emails-a-day and new-contact rules say.
const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
const NOTICE = "Your trial ends soon";
const THANKS = "Thank you";
let app;
let m;

before(async () => {
	app = await startTestApp();
	m = {
		apiKeys: await import("../app/(app)/api-keys/actions.js"),
		newsletters: await import("../app/(app)/newsletters/actions.js"),
		automations: await import("../lib/automations.js"),
		unsubscribeRoute: await import("../app/api/unsubscribe/route.js"),
		AutomationRun: (await import("../models/AutomationRun.js")).default,
		Contact: (await import("../models/Contact.js")).default,
		Message: (await import("../models/Message.js")).default,
		Suppression: (await import("../models/Suppression.js")).default,
	};
});

after(() => app?.stop());

async function customer(email) {
	const user = await signIn(email);
	await activate(user);
	user.slug = email.split("@")[0].replace(/[^a-z0-9]/g, "-");
	const url = await as(user, () =>
		catchRedirect(
			m.newsletters.saveNewsletter(
				null,
				form({
					name: `${user.slug} news`,
					slug: user.slug,
					fromEmail: `hello@${user.slug}.mailcheapmail.com`,
					postalAddress: "1 Main St, Paris",
					welcomeEnabled: "on",
					welcomeSubject: "Welcome aboard",
					welcomeContent: "Thanks for joining.",
				})
			)
		)
	);
	user.newsletterId = url.split("/").at(-1);
	user.key = (await as(user, () => m.apiKeys.createApiKey(null, form({ name: "Agent", level: "full" })))).key;
	return user;
}

// The reminder as it is used: five days after the tag, unless they cancelled, a notice; three days on, a thank-you to
// those who pay.
const reminder = ({ notice = true } = {}) => [
	{ type: "wait", amount: 5, unit: "days" },
	{
		type: "condition",
		check: { type: "tagged", tag: "trial cancelled" },
		yes: [],
		no: [
			{ type: "email", subject: NOTICE, content: "<p>It ends in two days.</p>", ...(notice && { notice: true }) },
			{ type: "wait", amount: 3, unit: "days" },
			{ type: "condition", check: { type: "tagged", tag: "paying" }, yes: [{ type: "email", subject: THANKS, content: "<p>Thanks.</p>" }], no: [] },
		],
	},
];

async function createAutomation(user, body) {
	const created = await callApi("POST", "/api/v1/automations", { key: user.key, body: { newsletter: user.slug, ...body } });
	assert.equal(created.status, 201, JSON.stringify(created.body));
	const turned = await callApi("POST", `/api/v1/automations/${created.body.id}/on`, { key: user.key });
	assert.equal(turned.status, 200, JSON.stringify(turned.body));
	return created.body;
}

const createReminder = (user, options) => createAutomation(user, { name: "Reminder", trigger: { type: "tagged", tag: "trial started" }, steps: reminder(options) });

async function signUp(user, email, body = {}) {
	const added = await callApi("POST", "/api/v1/contacts", { key: user.key, body: { newsletter: user.slug, email, ...body } });
	assert.ok([200, 201].includes(added.status), JSON.stringify(added.body));
	await flushAfter();
	return added.body;
}

async function tag(user, contactId, tags) {
	const tagged = await callApi("POST", "/api/v1/contacts/tag", { key: user.key, body: { newsletter: user.slug, contacts: [contactId], tags } });
	assert.equal(tagged.status, 200, JSON.stringify(tagged.body));
	await flushAfter();
}

const setStatus = (user, contactId, status) => m.Contact.updateOne({ accountId: user.accountId, _id: contactId }, { $set: { status } });
const emailsTo = (address) => sesEmails.filter(({ to }) => String(to).includes(address)).map(({ subject }) => subject);
const run = (user, automationId, at = new Date()) => m.automations.runAutomation({ accountId: user.accountId, automationId, now: at });
const findRun = (user, automationId, contactId) => m.AutomationRun.findOne({ accountId: user.accountId, automationId, contactId }).lean();
const day = (days) => new Date(Date.now() + days * DAY_MS + 10 * MINUTE_MS);

describe("the rule", () => {
	const steps = [
		{ _id: "a", type: "action", action: { type: "add_tag", tag: "seen" } },
		{ _id: "w", type: "wait", amount: 1, unit: "days" },
		{ _id: "c", type: "condition", check: { type: "tagged", tag: "x" } },
		{ _id: "n", type: "email", notice: true, parentId: "c", branch: "no" },
		{ _id: "w2", type: "wait", amount: 1, unit: "days", parentId: "c", branch: "no" },
		{ _id: "e", type: "email", parentId: "c", branch: "no" },
		{ _id: "y", type: "email", parentId: "c", branch: "yes" },
	];

	test("only an email step marked true is a notice, and only unsubscribed and dormant contacts get one beyond the active", () => {
		assert.deepEqual(NOTICE_STATUSES, ["unsubscribed", "dormant"]);
		assert.equal(isNotice({ type: "email", notice: true }), true);
		assert.equal(isNotice({ type: "email" }), false);
		assert.equal(isNotice({ type: "email", notice: "true" }), false);
		assert.equal(isNotice({ type: "action", notice: true }), false);
		assert.equal(isNotice(null), false);
	});

	test("a stop leads to a notice when the first email on a path from it is one", () => {
		assert.equal(startsWithNotice(steps), true, "through the action and down the condition's no branch");
		assert.equal(leadsToNotice(steps, "c"), true);
		assert.equal(leadsToNotice(steps, "n"), true);
		assert.equal(leadsToNotice(steps, "e"), false, "the email after the notice isn't one");
		assert.equal(leadsToNotice(steps, "y"), false);
		assert.equal(leadsToNotice(steps, "gone"), false);
		assert.equal(startsWithNotice(steps.filter(({ _id }) => _id !== "n")), false, "another email comes first on every path");
		assert.equal(startsWithNotice([]), false);
	});

	test("a notice is off the bulk lane, and an automation's other emails stay on it", () => {
		assert.equal(getLaneKind({ kind: "automation", notice: true }), "notice");
		assert.equal(getLaneKind({ kind: "automation" }), "automation");
		assert.equal(getLaneKind({ kind: "welcome" }), "welcome");
		assert.equal(isBulkKind(getLaneKind({ kind: "automation", notice: true })), false);
		assert.equal(isBulkMessage({ kind: "automation", notice: true }), false);
		assert.equal(isBulkMessage({ kind: "automation" }), true);
		assert.equal(isBulkMessage({ kind: "campaign" }), true);
		assert.equal(isBulkMessage({ kind: "welcome" }), false);
	});
});

describe("the mark on an email step", () => {
	test("is set through the API, shows on the step, and stays when a save says nothing about it", async () => {
		const user = await customer("mark@example.com");
		const automation = await createReminder(user);
		const [, condition] = automation.steps;
		const [notice, , paying] = condition.no;
		assert.equal(notice.notice, true);
		assert.equal(paying.yes[0].notice, false);
		assert.equal(condition.notice, null, "an email's only");

		// As the dashboard's canvas saves: every step by its id, nothing about notice.
		const strip = (steps) => steps.map(({ id, type, amount, unit, subject, content, check, yes, no }) => ({
			id,
			type,
			...(type === "wait" && { amount, unit }),
			...(type === "email" && { subject, content }),
			...(type === "condition" && { check: { type: check.type, tag: check.tag }, yes: strip(yes), no: strip(no) }),
		}));
		const saved = await callApi("PATCH", `/api/v1/automations/${automation.id}`, { key: user.key, body: { steps: strip(automation.steps) } });
		assert.equal(saved.status, 200, JSON.stringify(saved.body));
		assert.equal(saved.body.steps[1].no[0].notice, true, "kept");
		assert.equal(saved.body.steps[1].no[0].id, notice.id, "and every step keeps its id");
		assert.equal(saved.body.steps[1].no[2].yes[0].notice, false);

		const steps = strip(automation.steps);
		steps[1].no[0].notice = false;
		const unmarked = await callApi("PATCH", `/api/v1/automations/${automation.id}`, { key: user.key, body: { steps } });
		assert.equal(unmarked.body.steps[1].no[0].notice, false, "false takes it off");
	});
});

describe("an unsubscribed or dormant contact", () => {
	for (const status of ["unsubscribed", "dormant"]) {
		test(`${status} before the tag: enters, gets the notice and leaves, with nothing after it`, async () => {
			const user = await customer(`${status}-early@example.com`);
			const automation = await createReminder(user);
			const address = `${status}-teacher@example.com`;
			const contact = await signUp(user, address, { tags: ["paying"] });
			await setStatus(user, contact.id, status);
			await tag(user, contact.id, ["trial started"]);
			const entered = await findRun(user, automation.id, contact.id);
			assert.equal(entered?.status, "active", "the tag starts it for them too");

			assert.equal((await run(user, automation.id)).sent, 0, "not before its time");
			assert.equal((await run(user, automation.id, day(5))).sent, 1);
			assert.deepEqual(emailsTo(address), ["Welcome aboard", NOTICE]);
			const left = await findRun(user, automation.id, contact.id);
			assert.equal(left.status, "finished", "their path ends with the notice");
			assert.equal(left.sentStepIds.length, 1);

			assert.equal((await run(user, automation.id, day(9))).sent, 0);
			assert.deepEqual(emailsTo(address), ["Welcome aboard", NOTICE], "the thank-you never reaches them, though they have its tag");
			const message = await m.Message.findOne({ accountId: user.accountId, automationId: automation.id, contactId: contact.id }).lean();
			assert.deepEqual([message.kind, message.notice, message.status], ["automation", true, "sent"]);
			assert.equal((await m.Contact.findOne({ accountId: user.accountId, _id: contact.id }).lean()).status, status, "and their status never changes");
		});

		test(`${status} while waiting: stays for the notice, and leaves every other automation`, async () => {
			const user = await customer(`${status}-late@example.com`);
			const automation = await createReminder(user);
			const other = await createAutomation(user, {
				name: "Tips",
				trigger: { type: "tagged", tag: "trial started" },
				steps: [{ type: "wait", amount: 1, unit: "days" }, { type: "email", subject: "A tip", content: "<p>Tip</p>" }],
			});
			const address = `${status}-later@example.com`;
			const contact = await signUp(user, address);
			await tag(user, contact.id, ["trial started"]);
			assert.equal((await findRun(user, other.id, contact.id)).status, "active");

			if (status === "unsubscribed") {
				const token = createUnsubscribeToken({ contactId: contact.id, newsletterId: user.newsletterId });
				const response = await m.unsubscribeRoute.POST(new Request(`http://localhost:3000/api/unsubscribe?token=${token}`, { method: "POST" }));
				assert.equal(response.status, 200);
				assert.deepEqual([(await findRun(user, other.id, contact.id)).status, (await findRun(user, other.id, contact.id)).exitReason], ["exited", "unsubscribed"], "out of the other one at once");
			} else {
				await setStatus(user, contact.id, status);
				assert.equal((await run(user, other.id, day(1))).sent, 0);
				assert.deepEqual([(await findRun(user, other.id, contact.id)).status, (await findRun(user, other.id, contact.id)).exitReason], ["exited", "dormant"], "out of the other one at its next email");
			}
			assert.equal((await findRun(user, automation.id, contact.id)).status, "active", "still on their way to the notice");

			assert.equal((await run(user, automation.id, day(5))).sent, 1);
			assert.deepEqual(emailsTo(address), ["Welcome aboard", NOTICE]);
			assert.equal((await findRun(user, automation.id, contact.id)).status, "finished");
			assert.equal((await run(user, automation.id, day(9))).sent, 0);
		});
	}

	test("leaves without an email when the branch its condition picks has another email first", async () => {
		const user = await customer("other-branch@example.com");
		const automation = await createAutomation(user, {
			trigger: { type: "tagged", tag: "trial started" },
			steps: [
				{ type: "wait", amount: 1, unit: "days" },
				{
					type: "condition",
					check: { type: "tagged", tag: "vip" },
					yes: [{ type: "email", subject: "An offer", content: "<p>Offer</p>" }],
					no: [{ type: "email", subject: NOTICE, content: "<p>Soon.</p>", notice: true }],
				},
			],
		});
		const contact = await signUp(user, "vip-gone@example.com", { tags: ["vip"] });
		await setStatus(user, contact.id, "unsubscribed");
		await tag(user, contact.id, ["trial started"]);
		assert.equal((await findRun(user, automation.id, contact.id)).status, "active", "a notice could be next");
		assert.equal((await run(user, automation.id, day(1))).sent, 0);
		const left = await findRun(user, automation.id, contact.id);
		assert.deepEqual([left.status, left.exitReason], ["exited", "unsubscribed"]);
		assert.deepEqual(emailsTo("vip-gone@example.com"), ["Welcome aboard"]);
	});

	test("never enters an automation without a notice, by its tag or added by hand", async () => {
		const user = await customer("no-notice@example.com");
		const plain = await createReminder(user, { notice: false });
		const byHand = await createAutomation(user, { name: "By hand", trigger: { type: "added" }, steps: [{ type: "email", subject: "Hello", content: "<p>Hi</p>" }] });
		const noticeByHand = await createAutomation(user, { name: "Notice by hand", trigger: { type: "added" }, steps: [{ type: "email", subject: NOTICE, content: "<p>Soon.</p>", notice: true }] });
		const contact = await signUp(user, "stays-out@example.com");
		await setStatus(user, contact.id, "unsubscribed");
		await tag(user, contact.id, ["trial started"]);
		assert.equal(await findRun(user, plain.id, contact.id), null);

		const refused = await callApi("POST", `/api/v1/automations/${byHand.id}/people`, { key: user.key, body: { contact: contact.id } });
		assert.equal(refused.status, 409, JSON.stringify(refused.body));
		const added = await callApi("POST", `/api/v1/automations/${noticeByHand.id}/people`, { key: user.key, body: { contact: contact.id } });
		assert.equal(added.body.added, true, JSON.stringify(added.body));
		assert.equal((await run(user, noticeByHand.id)).sent, 1);
		assert.deepEqual(emailsTo("stays-out@example.com"), ["Welcome aboard", NOTICE]);
	});
});

describe("a signups only key, which can sit in a web page", () => {
	test("can't add for notices, and its tags never start a notice for someone who unsubscribed", async () => {
		const user = await customer("public-key@example.com");
		const automation = await createReminder(user);
		const publicKey = (await as(user, () => m.apiKeys.createApiKey(null, form({ name: "Form", level: "signups" })))).key;

		const refused = await callApi("POST", "/api/v1/contacts", { key: publicKey, body: { newsletter: user.slug, email: "stranger@example.com", noticesOnly: true, tags: ["trial started"] } });
		assert.equal(refused.status, 403, JSON.stringify(refused.body));
		assert.equal(await m.Contact.countDocuments({ accountId: user.accountId, email: "stranger@example.com" }), 0, "nobody was added");

		const contact = await signUp(user, "said-no@example.com");
		await setStatus(user, contact.id, "unsubscribed");
		const again = await callApi("POST", "/api/v1/contacts", { key: publicKey, body: { newsletter: user.slug, email: "said-no@example.com", tags: ["trial started"] } });
		await flushAfter();
		assert.equal(again.status, 200, JSON.stringify(again.body));
		assert.equal(again.body.status, "unsubscribed");
		assert.equal(await findRun(user, automation.id, contact.id), null, "the form's tag starts nothing for them");

		// The same tag from the account's own full access key is the trial itself: it starts the reminder
		await m.Contact.updateOne({ accountId: user.accountId, _id: contact.id }, { $set: { tags: [] } });
		await tag(user, contact.id, ["trial started"]);
		assert.equal((await findRun(user, automation.id, contact.id))?.status, "active");
	});
});

describe("a notice taken out of the automation and put back", () => {
	test("is a notice again, as Undo on the canvas does it: by its id, saying nothing about the mark", async () => {
		const user = await customer("undo@example.com");
		const single = [{ type: "email", subject: NOTICE, content: "<p>Soon.</p>", notice: true }];
		const automation = await createAutomation(user, { name: "One notice", trigger: { type: "tagged", tag: "trial started" }, steps: single });
		const [step] = automation.steps;
		assert.equal(step.notice, true);

		const other = [{ type: "email", subject: THANKS, content: "<p>Thanks.</p>" }];
		const removed = await callApi("PATCH", `/api/v1/automations/${automation.id}`, { key: user.key, body: { steps: other } });
		assert.equal(removed.status, 200, JSON.stringify(removed.body));
		assert.equal(removed.body.steps.some(({ id }) => id === step.id), false, "taken out");

		const back = await callApi("PATCH", `/api/v1/automations/${automation.id}`, { key: user.key, body: { steps: [{ id: step.id, type: "email", subject: NOTICE, content: "<p>Soon.</p>" }] } });
		assert.equal(back.status, 200, JSON.stringify(back.body));
		assert.deepEqual([back.body.steps[0].id, back.body.steps[0].notice], [step.id, true]);
	});
});

describe("a click in an old issue", () => {
	test("never starts a notice for someone who unsubscribed: only a tag does", async () => {
		const user = await customer("old-click@example.com");
		const clicked = await createAutomation(user, { name: "Clicked", trigger: { type: "clicked" }, steps: [{ type: "email", subject: NOTICE, content: "<p>Soon.</p>", notice: true }] });
		const contact = await signUp(user, "clicker@example.com");
		await setStatus(user, contact.id, "unsubscribed");
		const stored = await m.Contact.findOne({ accountId: user.accountId, _id: contact.id }).lean();
		const entered = await m.automations.enterAutomations({ newsletter: { accountId: user.accountId, _id: stored.newsletterId }, contact: stored, trigger: "clicked", url: "https://example.com/" });
		assert.deepEqual(entered, []);
		assert.equal(await findRun(user, clicked.id, contact.id), null);
	});
});

describe("an address that can't be emailed", () => {
	for (const status of ["bounced", "complained"]) {
		test(`${status}: never enters for a notice, and leaves without it when it happens on the way`, async () => {
			const user = await customer(`${status}-out@example.com`);
			const automation = await createReminder(user);
			const early = await signUp(user, `${status}-early@example.com`);
			await setStatus(user, early.id, status);
			await tag(user, early.id, ["trial started"]);
			assert.equal(await findRun(user, automation.id, early.id), null);

			const late = await signUp(user, `${status}-late@example.com`);
			await tag(user, late.id, ["trial started"]);
			await setStatus(user, late.id, status);
			assert.equal((await run(user, automation.id, day(5))).sent, 0);
			const left = await findRun(user, automation.id, late.id);
			assert.deepEqual([left.status, left.exitReason], ["exited", status]);
			assert.deepEqual(emailsTo(`${status}-late@example.com`), ["Welcome aboard"]);
		});
	}

	test("suppressed: an unsubscribed contact on the account's never-email list gets no notice", async () => {
		const user = await customer("suppressed-out@example.com");
		const automation = await createReminder(user);
		const contact = await signUp(user, "never-email@example.com");
		await setStatus(user, contact.id, "unsubscribed");
		await m.Suppression.create({ accountId: user.accountId, email: "never-email@example.com", reason: "manual" });
		await tag(user, contact.id, ["trial started"]);
		assert.equal((await run(user, automation.id, day(5))).sent, 0);
		const left = await findRun(user, automation.id, contact.id);
		assert.deepEqual([left.status, left.exitReason], ["exited", "suppressed"]);
		assert.deepEqual(emailsTo("never-email@example.com"), ["Welcome aboard"]);
		const message = await m.Message.findOne({ accountId: user.accountId, automationId: automation.id, contactId: contact.id }).lean();
		assert.equal(message.status, "suppressed");
	});

	test("a notice claimed for someone whose step lost its mark meanwhile doesn't go", async () => {
		const user = await customer("unmarked@example.com");
		const automation = await createAutomation(user, { trigger: { type: "tagged", tag: "trial started" }, steps: [{ type: "email", subject: NOTICE, content: "<p>Soon.</p>", notice: true }] });
		const contact = await signUp(user, "claimed@example.com");
		await setStatus(user, contact.id, "unsubscribed");
		await tag(user, contact.id, ["trial started"]);
		const waiting = await findRun(user, automation.id, contact.id);
		const sending = await import("../lib/sending.js");
		const message = await m.Message.create({
			kind: "automation",
			notice: true,
			accountId: user.accountId,
			newsletterId: user.newsletterId,
			automationId: automation.id,
			stepId: waiting.stepId,
			contactId: contact.id,
			email: "claimed@example.com",
		});
		const Automation = (await import("../models/Automation.js")).default;
		await Automation.updateOne({ accountId: user.accountId, _id: automation.id }, { $unset: { "steps.0.notice": 1 } });
		const result = await sending.sendMessageBatch({ accountId: String(user.accountId), messageIds: [String(message._id)] });
		assert.deepEqual([result.sent, result.suppressed], [0, 1]);
		assert.deepEqual(emailsTo("claimed@example.com"), ["Welcome aboard"]);
	});
});

describe("an active contact", () => {
	test("gets the notice and goes on to what comes after it", async () => {
		const user = await customer("active-notice@example.com");
		const automation = await createReminder(user);
		const contact = await signUp(user, "paying-teacher@example.com", { tags: ["paying"] });
		await tag(user, contact.id, ["trial started"]);
		assert.equal((await run(user, automation.id, day(5))).sent, 1);
		const waiting = await findRun(user, automation.id, contact.id);
		assert.equal(waiting.status, "active", "on to the thank-you");
		assert.equal((await run(user, automation.id, day(8))).sent, 1);
		assert.deepEqual(emailsTo("paying-teacher@example.com"), ["Welcome aboard", NOTICE, THANKS]);
		assert.equal((await findRun(user, automation.id, contact.id)).status, "finished");
	});

	test("who cancelled gets nothing, as before", async () => {
		const user = await customer("cancelled-notice@example.com");
		const automation = await createReminder(user);
		const contact = await signUp(user, "cancelled-teacher@example.com", { tags: ["trial cancelled"] });
		await setStatus(user, contact.id, "unsubscribed");
		await tag(user, contact.id, ["trial started"]);
		assert.equal((await run(user, automation.id, day(5))).sent, 0);
		assert.equal((await findRun(user, automation.id, contact.id)).status, "finished", "down the empty branch");
		assert.deepEqual(emailsTo("cancelled-teacher@example.com"), ["Welcome aboard"]);
	});
});

describe("an email that isn't a notice", () => {
	test("goes to nobody but active contacts, in the same automation shape", async () => {
		const user = await customer("plain-shape@example.com");
		const automation = await createReminder(user, { notice: false });
		const active = await signUp(user, "plain-active@example.com");
		const leaver = await signUp(user, "plain-leaver@example.com");
		await tag(user, active.id, ["trial started"]);
		await tag(user, leaver.id, ["trial started"]);
		const token = createUnsubscribeToken({ contactId: leaver.id, newsletterId: user.newsletterId });
		await m.unsubscribeRoute.POST(new Request(`http://localhost:3000/api/unsubscribe?token=${token}`, { method: "POST" }));
		const left = await findRun(user, automation.id, leaver.id);
		assert.deepEqual([left.status, left.exitReason], ["exited", "unsubscribed"], "at once, as before");

		assert.equal((await run(user, automation.id, day(5))).sent, 1);
		assert.deepEqual(emailsTo("plain-active@example.com"), ["Welcome aboard", NOTICE]);
		assert.deepEqual(emailsTo("plain-leaver@example.com"), ["Welcome aboard"]);
		const message = await m.Message.findOne({ accountId: user.accountId, automationId: automation.id, contactId: active.id }).lean();
		assert.equal(message.notice, undefined);
		assert.equal(message.firstSend, true, "and it counts as a new contact's first email");
	});
});

describe("the rules a notice skips", () => {
	const single = (subject, notice = false) => [{ type: "email", subject, content: "<p>Hi</p>", ...(notice && { notice: true }) }];

	test("emails a day: a notice goes as a third email, and isn't counted among the two", async () => {
		const user = await customer("notice-per-day@example.com");
		const ids = {};
		for (const [name, notice] of [["A", false], ["B", false], ["N", true], ["C", false]]) {
			ids[name] = (await createAutomation(user, { name, steps: single(name, notice) })).id;
		}
		const busy = await signUp(user, "busy-teacher@example.com");
		assert.deepEqual([(await run(user, ids.A)).sent, (await run(user, ids.B)).sent, (await run(user, ids.N)).sent], [1, 1, 1], "the notice, third that day, still goes");
		assert.equal((await run(user, ids.C)).sent, 0, "another email waits for the next day");
		assert.equal((await findRun(user, ids.C, busy.id)).status, "active");

		const other = await customer("notice-first@example.com");
		const next = {};
		for (const [name, notice] of [["N", true], ["A", false], ["B", false]]) {
			next[name] = (await createAutomation(other, { name, steps: single(name, notice) })).id;
		}
		await signUp(other, "calm-teacher@example.com");
		assert.deepEqual([(await run(other, next.N)).sent, (await run(other, next.A)).sent, (await run(other, next.B)).sent], [1, 1, 1], "the notice leaves the day's two to the others");
	});

	test("readers only: a notice that is the third email goes to someone who never opened", async () => {
		const user = await customer("notice-readers@example.com");
		const steps = [
			{ type: "email", subject: "First", content: "<p>One</p>" },
			{ type: "wait", amount: 2, unit: "days" },
			{ type: "email", subject: "Second", content: "<p>Two</p>" },
			{ type: "wait", amount: 3, unit: "days" },
			{ type: "email", subject: NOTICE, content: "<p>Soon.</p>", notice: true },
		];
		const automation = await createAutomation(user, { steps });
		const contact = await signUp(user, "never-opens@example.com");
		assert.equal((await run(user, automation.id)).sent, 1);
		assert.equal((await run(user, automation.id, day(2))).sent, 1);
		assert.equal((await run(user, automation.id, day(5))).sent, 1, "no wait for a sign that they read");
		assert.deepEqual(emailsTo("never-opens@example.com"), ["First", "Second", NOTICE]);
		assert.equal((await findRun(user, automation.id, contact.id)).status, "finished");
	});

	test("new contacts in steps: a notice isn't a first send", async () => {
		const user = await customer("notice-new@example.com");
		const automation = await createAutomation(user, { trigger: { type: "tagged", tag: "trial started" }, steps: single(NOTICE, true) });
		const contact = await signUp(user, "new-teacher@example.com", { noticesOnly: true, tags: ["trial started"] });
		assert.equal((await run(user, automation.id)).sent, 1);
		const message = await m.Message.findOne({ accountId: user.accountId, automationId: automation.id, contactId: contact.id }).lean();
		assert.deepEqual([message.notice, message.firstSend], [true, undefined]);
	});

	test("its email carries the unsubscribe link and headers, as every email of the newsletter does", async () => {
		const user = await customer("notice-footer@example.com");
		const automation = await createAutomation(user, { trigger: { type: "tagged", tag: "trial started" }, steps: single(NOTICE, true) });
		await signUp(user, "footer-teacher@example.com", { noticesOnly: true, tags: ["trial started"] });
		assert.equal((await run(user, automation.id)).sent, 1);
		const email = sesEmails.findLast(({ to }) => String(to).includes("footer-teacher@example.com"));
		assert.match(email.headers["List-Unsubscribe"], /\/api\/unsubscribe\?/);
		assert.equal(email.headers["List-Unsubscribe-Post"], "List-Unsubscribe=One-Click");
		assert.match(email.html, />Unsubscribe<\/a>/);
		// Its reader may have unsubscribed, or never subscribed: the footer says what the email is, not that they subscribed
		assert.match(email.html, /You're receiving this because it's about your account with /);
		assert.doesNotMatch(email.html, /because you subscribed to/);
		assert.match(email.text, /You're receiving this because it's about your account with /);
	});

	test("an email that isn't a notice keeps the newsletter's own footer sentence", async () => {
		const user = await customer("plain-footer@example.com");
		const automation = await createAutomation(user, { trigger: { type: "tagged", tag: "trial started" }, steps: single(THANKS, false) });
		await signUp(user, "plain-footer-teacher@example.com", { tags: ["trial started"] });
		assert.equal((await run(user, automation.id)).sent, 1);
		const email = sesEmails.findLast(({ to }) => String(to).includes("plain-footer-teacher@example.com"));
		assert.match(email.html, /You're receiving this because you subscribed to /);
		assert.doesNotMatch(email.html, /about your account with/);
	});
});

describe("someone added for notices only", () => {
	test("starts unsubscribed, gets no welcome email, and their tags start the automations a notice opens", async () => {
		const user = await customer("notices-only@example.com");
		const automation = await createReminder(user);
		const plain = await createAutomation(user, { name: "Tips", trigger: { type: "tagged", tag: "trial started" }, steps: [{ type: "email", subject: "A tip", content: "<p>Tip</p>" }] });
		const added = await callApi("POST", "/api/v1/contacts", {
			key: user.key,
			body: { newsletter: user.slug, email: "trial-only@example.com", noticesOnly: true, tags: ["trial started"], source: "app" },
		});
		await flushAfter();
		assert.equal(added.status, 201, JSON.stringify(added.body));
		assert.deepEqual([added.body.status, added.body.created], ["unsubscribed", true]);
		assert.deepEqual(emailsTo("trial-only@example.com"), [], "no welcome email");
		assert.equal((await findRun(user, automation.id, added.body.id))?.status, "active");
		assert.equal(await findRun(user, plain.id, added.body.id), null, "nothing but the notice's automation");

		assert.equal((await run(user, automation.id, day(5))).sent, 1);
		assert.equal((await run(user, plain.id, day(5))).sent, 0);
		assert.deepEqual(emailsTo("trial-only@example.com"), [NOTICE]);

		const again = await callApi("POST", "/api/v1/contacts", { key: user.key, body: { newsletter: user.slug, email: "trial-only@example.com" } });
		assert.deepEqual([again.status, again.body.status], [200, "unsubscribed"], "signing up again without resubscribe leaves them as they are");
	});

	test("an address that's already a contact keeps its status, and bounced addresses stay out", async () => {
		const user = await customer("notices-existing@example.com");
		const automation = await createReminder(user);
		const active = await signUp(user, "already-here@example.com");
		const again = await callApi("POST", "/api/v1/contacts", { key: user.key, body: { newsletter: user.slug, email: "already-here@example.com", noticesOnly: true, tags: ["trial started"] } });
		await flushAfter();
		assert.deepEqual([again.status, again.body.status, again.body.id], [200, "active", active.id]);
		assert.equal((await findRun(user, automation.id, active.id))?.status, "active", "tagged as tag_contacts would");

		await m.Suppression.create({ accountId: user.accountId, email: "bounced-before@example.com", reason: "bounce" });
		const bounced = await callApi("POST", "/api/v1/contacts", { key: user.key, body: { newsletter: user.slug, email: "bounced-before@example.com", noticesOnly: true, tags: ["trial started"] } });
		await flushAfter();
		assert.equal(bounced.body.status, "bounced");
		assert.equal(await findRun(user, automation.id, bounced.body.id), null);

		const both = await callApi("POST", "/api/v1/contacts", { key: user.key, body: { newsletter: user.slug, email: "both@example.com", noticesOnly: true, resubscribe: true } });
		assert.equal(both.status, 400);
		assert.equal(await m.Contact.exists({ accountId: user.accountId, email: "both@example.com" }), null);
	});
});
