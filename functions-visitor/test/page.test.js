const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { fetchPage, fetchPicture } = require("../page");

const refused = /only open public web pages/;

test("private and strange addresses are refused", async () => {
  for (const address of ["http://127.0.0.1/", "http://localhost/", "http://169.254.169.254/computeMetadata/v1/", "http://[::1]/", "http://10.0.0.1/", "http://2130706433/", "https://user:pass@example.com/", "http://example.com:22/"]) {
    await assert.rejects(fetchPage(address), refused, address);
  }
  await assert.rejects(fetchPage("file:///etc/passwd"));
});

/** A server of our own; the address check is let through for it, and only for it. */
async function serving(handler, work) {
  const server = http.createServer(handler).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const { port } = server.address(), { checkUrl } = require("../wikiware/webpages");
  const check = (url) => { if (url.port !== String(port) || url.hostname !== "site.test") checkUrl(url); };
  const lookup = (_, options, done) => (options.all ? done(null, [{ address: "127.0.0.1", family: 4 }]) : done(null, "127.0.0.1", 4));
  try { await work((path, get = fetchPage) => get(`http://site.test:${port}${path}`, { check, lookup })); } finally { server.closeAllConnections(); server.close(); }
}

test("a page, a text and a PDF are told apart; redirects are checked again", () => serving((req, res) => {
  const say = (type, body, status = 200) => { res.writeHead(status, { "content-type": type }); res.end(body); };
  if (req.url === "/page") return say("text/html; charset=iso-8859-1", Buffer.from("<html>caf\xe9</html>", "latin1"));
  if (req.url === "/text") return say("text/plain", "plain words");
  if (req.url === "/pdf") return say("application/octet-stream", "%PDF-1.7 …");
  if (req.url === "/zip") return say("application/zip", "PK");
  if (req.url === "/big") return say("text/html", Buffer.alloc(13 * 1024 * 1024));
  if (req.url === "/moved") { res.writeHead(302, { location: "/text" }); return res.end(); }
  if (req.url === "/inside") { res.writeHead(302, { location: "http://169.254.169.254/" }); return res.end(); }
  if (req.url === "/round") { res.writeHead(302, { location: "/round" }); return res.end(); }
  return say("text/html", "no", 403);
}, async (get) => {
  assert.deepEqual([(await get("/page")).type, (await get("/page")).body], ["html", "<html>café</html>"]);
  assert.equal((await get("/text")).type, "text");
  assert.equal((await get("/pdf")).type, "pdf");
  assert.match((await get("/moved")).url, /\/text$/);
  await assert.rejects(get("/zip"), /can't read/);
  await assert.rejects(get("/big"), /too large/);
  await assert.rejects(get("/inside"), refused);
  await assert.rejects(get("/round"), /elsewhere/);
  await assert.rejects(get("/gone"), /answered 403/);
}));

test("a picture comes with its kind; anything else, or one from a private address, doesn't", async () => {
  await serving((req, res) => {
    if (req.url === "/moved") { res.writeHead(302, { location: "/a.webp" }); return res.end(); }
    if (req.url === "/inside") { res.writeHead(302, { location: "http://127.0.0.1/a.png" }); return res.end(); }
    const type = { "/a.webp": "image/webp", "/big": "image/png" }[req.url] || "text/html";
    res.writeHead(200, { "content-type": type });
    res.end(req.url === "/big" ? Buffer.alloc(6 * 1024 * 1024) : "RIFF");
  }, async (get) => {
    assert.deepEqual(await get("/moved", fetchPicture), { type: "image/webp", body: Buffer.from("RIFF") });
    for (const path of ["/page", "/inside", "/big"]) await assert.rejects(get(path, fetchPicture), /could not be fetched/, path);
  });
  await assert.rejects(fetchPicture("http://169.254.169.254/a.png"), /could not be fetched/);
});
