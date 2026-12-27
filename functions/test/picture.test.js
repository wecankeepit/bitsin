const { test } = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const ffmpeg = require("ffmpeg-static");
const { darkEdges, forThePage } = require("../lib/picture");

/** A drawing as ChatGPT sends it: a PNG of 1536 by 1024 with a box of the other color in the middle. */
const drawing = (ground, box, size = "1536x1024") => execFileSync(ffmpeg, ["-loglevel", "error", "-f", "lavfi", "-i", `color=${ground}:s=${size}`,
  "-vf", `drawbox=x=iw/4:y=ih/4:w=iw/2:h=ih/2:color=${box}:t=fill`, "-frames:v", "1", "-f", "image2pipe", "-c:v", "png", "pipe:1"], { maxBuffer: 1 << 26 });

const widthOf = (jpeg) => {
  for (let at = 2; at < jpeg.length; at += 2 + jpeg.readUInt16BE(at + 2)) if (jpeg[at + 1] === 0xc0) return jpeg.readUInt16BE(at + 7);
};

test("a large drawing becomes a JPEG for the page, and a small one keeps its size", async () => {
  const page = await forThePage(drawing("black", "white"));
  assert.equal(page.readUInt16BE(0), 0xffd8);
  assert.equal(widthOf(page), 1200);
  assert.equal(widthOf(await forThePage(drawing("black", "white", "300x200"))), 300);
});

test("the ground is read from the edges, whatever is in the middle", async () => {
  assert.equal(await darkEdges(drawing("black", "white")), true);
  assert.equal(await darkEdges(drawing("white", "black")), false);
});

test("something that is no picture is said", async () => {
  await assert.rejects(forThePage(Buffer.from("not a picture")), /could not be read/);
});
