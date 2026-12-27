import { generateArticleImage } from "./api";

/**
 * Pictures nobody asked for, drawn for articles that have none. Each takes a subscription minutes, so they are made one after the
 * other, and after a failure none is tried for an hour; the button on the article's page always tries.
 */
const FAILED = "bitsin.pictureFailed", PAUSE = 3_600_000;
let last: Promise<unknown> = Promise.resolve();

const resting = () => { try { return Date.now() - Number(localStorage.getItem(FAILED)) < PAUSE; } catch { return false; } };

export class NotNow extends Error {}

export function pictureInTurn(articleId: string): ReturnType<typeof generateArticleImage> {
  const mine = last.then(async () => {
    if (resting()) throw new NotNow("The last picture failed less than an hour ago.");
    try { return await generateArticleImage(articleId); } catch (err) {
      try { localStorage.setItem(FAILED, String(Date.now())); } catch { /* storage unavailable */ }
      throw err;
    }
  });
  last = mine.catch(() => {});
  return mine;
}
