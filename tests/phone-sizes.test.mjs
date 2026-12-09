import assert from "node:assert/strict";
import { test } from "node:test";
import { PHONE_QUERY, renderEmail } from "../lib/render-email.js";

// On a phone's screen an email's text, button and footer are larger than the sizes written inline, which are a
// computer's. The rules sit in a <style> of their own, which Gmail keeps whole even where it drops the dark colors'.
const newsletter = { _id: "6650f0c2a1b2c3d4e5f60718", name: "Field notes", postalAddress: "1 Main St, Springfield" };
const content = '<p>Hello there.</p><div data-button=""><a href="https://example.com/start">Start here</a></div><p>Bye.</p>';

function phoneBlock(html) {
	const blocks = [...html.matchAll(/<style>([\s\S]*?)<\/style>/g)].map(([, css]) => css);
	return blocks.filter((css) => css.includes(PHONE_QUERY));
}

test("a rich email's phone sizes: larger text, button and footer, in a block of their own", () => {
	const { html } = renderEmail({ format: "rich", html: content, subject: "Hi", newsletter });
	const [block, ...more] = phoneBlock(html);
	assert.equal(more.length, 0);
	assert.ok(block, "the email has its phone sizes");
	assert.match(block, /^\.email-text \{ font-size: 18px !important; \}$/m);
	assert.match(block, /^\.email-button a \{ font-size: 18px !important; line-height: 24px !important; padding: 14px 28px !important; \}$/m);
	assert.match(block, /^\.email-rule, \.email-faint \{ font-size: 14px !important; \}$/m);
	// Nothing else in the block: no color, no :root, nothing Gmail could refuse it for.
	assert.doesNotMatch(block, /color|:root|prefers-color-scheme/);
});

test("what the phone sizes name is in the email: the column, the button and the footer", () => {
	const { html } = renderEmail({ format: "rich", html: content, subject: "Hi", newsletter });
	assert.match(html, /<table role="presentation" class="email-text"[^>]*style="max-width:600px;[^"]*font-size:16px;/);
	assert.match(html, /<td class="email-button"[^>]*><a href="https:\/\/example\.com\/start" style="[^"]*font-size:16px;/);
	assert.match(html, /<td class="email-muted email-rule" style="padding:32px 0 0;font-size:12px;/);
});

test("Markdown issues, confirmations and archive pages have them; a whole HTML email keeps its own design", () => {
	assert.equal(phoneBlock(renderEmail({ markdown: "Hello", subject: "Hi", newsletter }).html).length, 1);
	assert.equal(phoneBlock(renderEmail({ format: "rich", html: content, subject: "Hi", newsletter, isConfirmation: true }).html).length, 1);
	assert.equal(phoneBlock(renderEmail({ markdown: "Hello", subject: "Hi", newsletter, isWebVersion: true }).html).length, 1);
	const whole = "<!DOCTYPE html><html><head></head><body><p>Own design</p></body></html>";
	assert.equal(phoneBlock(renderEmail({ format: "html", html: whole, subject: "Hi", newsletter }).html).length, 0);
});
