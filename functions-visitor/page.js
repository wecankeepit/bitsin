/**
 * page.js: fetches a web page that a visitor wants to keep. Anyone can type an address, so only public ones are opened
 * (wikiware/webpages.js holds those checks): each name is resolved here and refused when it leads to a private network,
 * again at every redirect, with limits on size and time.
 */
const http = require("http");
const https = require("https");
const zlib = require("zlib");
const { checkUrl, publicLookup } = require("./wikiware/webpages");

const MOST_BYTES = 12 * 1024 * 1024, MOST_REDIRECTS = 5, TIME_MS = 20_000;
const say = (words) => Object.assign(new Error(words), { say: true });

function once(url, signal, lookup) {
  return new Promise((resolve, reject) => {
    const req = (url.protocol === "https:" ? https : http).get(url, {
      lookup, signal, agent: false,
      headers: { "User-Agent": "Mozilla/5.0 (compatible; bitsin/1.0)", Accept: "text/html,application/xhtml+xml,application/pdf;q=0.9,text/plain;q=0.8", "Accept-Language": "en", "Accept-Encoding": "gzip, br" },
    }, (res) => {
      const { statusCode: status, headers } = res;
      if (status >= 300 && status < 400 && headers.location) { res.destroy(); return resolve({ to: headers.location }); }
      if (status !== 200) { res.destroy(); return resolve({ status }); }
      const packed = String(headers["content-encoding"] || "").toLowerCase();
      const body = packed === "gzip" ? res.pipe(zlib.createGunzip()) : packed === "br" ? res.pipe(zlib.createBrotliDecompress()) : res;
      const chunks = [];
      let size = 0;
      body.on("data", (c) => { size += c.length; if (size > MOST_BYTES) { reject(say("That page is too large to keep.")); res.destroy(); } else chunks.push(c); });
      body.on("end", () => resolve({ status, type: String(headers["content-type"] || "").toLowerCase(), body: Buffer.concat(chunks) }));
      body.on("error", reject);
      res.on("error", reject);
      res.on("aborted", () => reject(new Error("cut off")));
    });
    req.on("error", reject);
  });
}

/** { url, type: 'html' | 'pdf' | 'text', body: Buffer | string } */
async function fetchPage(address, { lookup = publicLookup, check = checkUrl } = {}) {
  let url;
  try { url = new URL(/^https?:\/\//i.test(address) ? address : `https://${address}`); } catch { throw say("That isn't a web address."); }
  url.hash = "";
  try {
    const signal = AbortSignal.timeout(TIME_MS);
    for (let hop = 0; ; hop += 1) {
      check(url);
      const got = await once(url, signal, lookup);
      if (got.to) {
        if (hop >= MOST_REDIRECTS) throw say("That page kept sending bitsin elsewhere.");
        url = new URL(got.to, url);
        continue;
      }
      if (got.status !== 200) throw say(`That site didn't let bitsin read the page (it answered ${got.status}). You can save the page as a PDF and add that, or paste its text.`);
      if (got.type.includes("application/pdf") || got.body.subarray(0, 5).toString("latin1") === "%PDF-") return { url: url.href, type: "pdf", body: got.body };
      if (got.type && !/^(text\/|application\/(xhtml|xml))/.test(got.type)) throw say("That address leads to a file bitsin can't read. Web pages and PDFs work.");
      const charset = (/charset=["']?([\w-]+)/.exec(got.type) || /<meta[^>]+charset=["']?([\w-]+)/i.exec(got.body.subarray(0, 2048).toString("latin1")) || [])[1] || "utf-8";
      let text;
      try { text = new TextDecoder(charset).decode(got.body); } catch { text = got.body.toString("utf8"); }
      return { url: url.href, type: /html/.test(got.type) || /^\s*<(!doctype|html)/i.test(text) ? "html" : "text", body: text };
    }
  } catch (error) {
    if (error.say) throw error;
    if (error.refused) throw say("bitsin can only open public web pages.");
    throw say(/abort|timeout/i.test(`${error.name} ${error.code}`) ? "That page took too long to load." : "That page could not be reached.");
  }
}

module.exports = { fetchPage };
