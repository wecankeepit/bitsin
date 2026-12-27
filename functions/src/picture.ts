/** What bitsin does with a picture an AI drew: a smaller file, and whether its ground is dark. */
import { execFile } from "child_process";
import ffmpegPath from "ffmpeg-static";

function ffmpeg(picture: Buffer, args: string[]): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = execFile(ffmpegPath || "ffmpeg", ["-hide_banner", "-loglevel", "error", "-i", "pipe:0", "-frames:v", "1", ...args, "pipe:1"],
      { encoding: "buffer", maxBuffer: 32 * 1024 * 1024 }, (err, out) => {
        if (err || !out.length) reject(new Error(`The picture could not be read: ${err?.message.slice(-200) || "nothing came out"}`));
        else resolve(out);
      });
    child.stdin?.on("error", () => undefined); // ffmpeg stopped reading: the callback says why
    child.stdin?.end(picture);
  });
}

/** A JPEG at most 1200 pixels wide: a drawing arrives as a PNG of several megabytes. */
export const forThePage = (picture: Buffer) =>
  ffmpeg(picture, ["-vf", "scale='min(1200,iw)':-1", "-q:v", "4", "-f", "mjpeg"]);

const SIDE = 40;

/** Whether the band near the picture's edges is dark, which decides how the page blends it in. */
export async function darkEdges(picture: Buffer): Promise<boolean> {
  const gray = await ffmpeg(picture, ["-vf", `scale=${SIDE}:${SIDE}:flags=area`, "-pix_fmt", "gray", "-f", "rawvideo"]);
  let sum = 0, count = 0;
  for (let y = 2; y < SIDE - 2; y++) {
    for (let x = 2; x < SIDE - 2; x++) {
      if (Math.min(x, y, SIDE - 1 - x, SIDE - 1 - y) >= 6) continue;
      sum += gray[y * SIDE + x];
      count++;
    }
  }
  return sum / count < 128;
}
