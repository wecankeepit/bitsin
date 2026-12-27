const test = require("node:test");
const assert = require("node:assert/strict");
const text = require("../text");

/** One line of a page as unpdf gives it. */
const line = (str, y, { x = 72, size = 10, width = str.length * size * 0.5 } = {}) => ({ str, x, y, width, height: size, fontSize: size, hasEOL: true });
const FULL = "This line of the article is as wide as the others are on this page, or nearly";

test("pasted text keeps its paragraphs and joins wrapped lines", () => {
  const got = text.fromPaste("# Title\r\n\r\nThe first line of an email that was wrapped at some width\nand goes on here.\n\n* one\n* two\n\nLast\u0000.");
  assert.equal(got, "## Title\n\nThe first line of an email that was wrapped at some width and goes on here.\n\n- one\n\n- two\n\nLast.");
});

test("a PDF loses its running heads and page numbers; words and pages are joined", () => {
  const page = (n, ...lines) => [line("A Journal of Things", 780), ...lines, line(String(n), 30, { x: 300 })];
  const got = text.fromPdfPages([
    page(1, line("The Heading", 740, { size: 18 }), line(`${FULL} exam-`, 700), line("ple of a paragraph that ends here.", 688), line(`${FULL} and goes on`, 660)),
    page(2, line("over the page.", 740), line("• An entry.", 700)),
    page(3, line(`${FULL}.`, 740)),
  ]);
  assert.equal(got, `## The Heading\n\n${FULL} example of a paragraph that ends here.\n\n${FULL} and goes on over the page.\n\n- An entry.\n\n${FULL}.`);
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

test("parts keep every word and stay under their length", () => {
  const blocks = Array.from({ length: 60 }, (_, i) => `Block ${i} ${"word ".repeat(i * 5)}`.trim());
  const whole = [...blocks, "long ".repeat(5000).trim(), "x".repeat(25_000)].join("\n\n"), parts = text.partsOf(whole);
  assert.ok(parts.every((p) => p.length <= 9000 && p));
  assert.equal(parts.join("").replace(/\s/g, ""), whole.replace(/\s/g, ""));
  assert.deepEqual(text.partsOf(" \n\n "), []);
});

test("tidying may change the layout and not the words", () => {
  const before = "The quick brown fox jumps over the lazy dog again and again. ".repeat(20);
  assert.ok(text.sameWords(before, before.replace(/\. /g, ".\n\n")));
  assert.ok(!text.sameWords(before, before.slice(0, before.length / 2)));
  assert.ok(!text.sameWords(before, `${before} ${"And more was made up. ".repeat(10)}`));
  assert.ok(!text.sameWords(before, ""));
});
