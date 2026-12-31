const test = require("node:test");
const assert = require("node:assert/strict");
const text = require("../text");

test("pasted text keeps its paragraphs and joins wrapped lines", () => {
  const got = text.fromPaste("# Title\r\n\r\nThe first line of an email that was wrapped at some width\nand goes on here.\n\n* one\n* two\n\nLast\u0000.");
  assert.equal(got, "## Title\n\nThe first line of an email that was wrapped at some width and goes on here.\n\n- one\n\n- two\n\nLast.");
});

test("a web page gives its article, without markup or scripts", () => {
  const para = "<p>" + "A sentence with <b>bold</b> words &lt;script&gt; and a <a href='javascript:alert(1)'>link</a>, long enough to count. ".repeat(6) + "</p>";
  const got = text.fromHtml(`<html><head><title>My page</title></head><body><nav><a href="/">Menu item</a></nav><article><h1>My page</h1><h2>Part</h2>${para}<ul><li>One</li><li>Two</li></ul><blockquote><p>Said so</p></blockquote>${para}<script>alert(1)</script></article></body></html>`, "https://example.com/a");
  assert.match(got.text, /^.*## Part/s);
  assert.match(got.text, /\n\n- One\n\n- Two\n\n> Said so\n\n/);
  assert.match(got.text, /bold words <script> and a link, long/);
  assert.doesNotMatch(got.text, /Menu item|alert|javascript/);
  assert.equal(got.title, "My page");
});

test("a page with nothing to read gives nothing", () => {
  const got = text.fromHtml("<html><body></body></html>", "https://example.com/");
  assert.ok(!got || !got.text);
});
