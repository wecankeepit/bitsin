// A stand-in for bloomwinnow and for the word timing endpoint, for the tests here.
const http = require("node:http");
const { execFileSync } = require("node:child_process");
const ffmpeg = require("ffmpeg-static");

const PIXEL = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");

/** A tone as long as a text of this many letters takes to read, as WAV. */
const tone = (letters) => execFileSync(ffmpeg, ["-loglevel", "error", "-f", "lavfi", "-i", `sine=frequency=300:duration=${letters / 13}`, "-ar", "22050", "-f", "wav", "pipe:1"], { maxBuffer: 1 << 28 });

/** `answer(body)` may give the reply to an ask: { status, body }. Every request is kept in `seen`. */
async function standIn(answer = () => null) {
  const seen = [];
  const files = new Map();
  let home;
  const server = http.createServer(async (req, res) => {
    let raw = "";
    for await (const part of req) raw += part;
    const body = raw ? JSON.parse(raw) : null;
    if (files.has(req.url)) return res.writeHead(200).end(files.get(req.url));
    seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, body });
    const send = (status, got) => res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(got));
    const file = (data, name) => { const at = `/files/${seen.length}.${name}`; files.set(at, data); return `${home}${at}`; };

    if (req.url === "/align") {
      const words = [...body.text.matchAll(/\S+/g)].map((m, i) => ({ word: m[0], start: i / 3, end: (i + 1) / 3, charStart: m.index, charEnd: m.index + m[0].length, score: 0.95 }));
      return send(200, { words, stats: { audioSec: words.length / 3 } });
    }
    const own = answer(body, req);
    if (own) return send(own.status ?? 200, own.body);
    if (req.url === "/voices") {
      return send(200, { voices: [
        { id: "google/gemini-3.8-flash-tts", title: "Gemini", tier: "paid", usdPer1kChars: 0.02, voices: ["Kore"], available: true },
        { id: "fish/s3-pro-free", title: "Fish, free", tier: "free", usdPer1kChars: 0, voices: [], available: true },
        { id: "fish/s3-pro", title: "Fish", tier: "paid", usdPer1kChars: 0.015, voices: [], available: true },
      ] });
    }
    if (body?.need?.out === "audio") return send(200, { status: "done", audio: { url: file(tone(body.text.length), "wav"), mime: "audio/wav" } });
    if (body?.need?.out === "image") return send(200, { status: "done", image: { url: file(PIXEL, "png"), mime: "image/png" } });
    return send(200, { status: "done", run_id: "c/t", answer: "Answered." });
  }).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  home = `http://127.0.0.1:${server.address().port}`;
  process.env.BLOOMWINNOW_API = home;
  process.env.MODAL_ALIGN_URL = `${home}/align`;
  return { seen, home, asks: () => seen.filter((s) => s.url === "/ask"), close: () => server.close() };
}

module.exports = { standIn, tone };
