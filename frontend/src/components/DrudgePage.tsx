import { useState, useEffect, useMemo } from "react";
import { Link } from "react-router-dom";
import { fetchArticles } from "../services/api";
import type { Article } from "../types";

const PAGE_SIZE = 60;
const SPLASH_COUNT = 5;
const IMG_MIN = 2;
const IMG_MAX = 5;

function buildTagAffinity(articles: Article[]) {
  const tagCounts = new Map<string, number>();
  for (const a of articles) {
    if (!a.lastReadAt) continue;
    for (const tag of a.tags) tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);
  }
  return { tagCounts, maxCount: Math.max(1, ...tagCounts.values()) };
}

function scoreArticle(a: Article, tagCounts: Map<string, number>, maxCount: number): number {
  const now = Date.now();
  const uploaded = a.uploadedAt?.getTime() ?? a.createdAt.getTime();
  const ageHours = (now - uploaded) / 3600000;
  const freshness = Math.max(0, 1 - ageHours / (14 * 24));

  let affinity = 0;
  if (maxCount > 0 && a.tags.length > 0) {
    for (const t of a.tags) affinity += (tagCounts.get(t) ?? 0) / maxCount;
    affinity /= a.tags.length;
  }

  return freshness * 0.6 + affinity * 0.25 + 0.15;
}

function diverseSelect(
  scored: { article: Article; score: number }[],
  limit: number,
): Article[] {
  const selected: Article[] = [];
  const tagPenalty = new Map<string, number>();
  const remaining = [...scored];

  while (selected.length < limit && remaining.length > 0) {
    let bestIdx = 0;
    let bestScore = -1;
    for (let i = 0; i < remaining.length; i++) {
      const { article, score } = remaining[i];
      let penalty = 0;
      for (const t of article.tags) penalty += tagPenalty.get(t) ?? 0;
      const adjusted = score - penalty * 0.05;
      if (adjusted > bestScore) {
        bestScore = adjusted;
        bestIdx = i;
      }
    }
    const pick = remaining.splice(bestIdx, 1)[0];
    selected.push(pick.article);
    for (const t of pick.article.tags) {
      tagPenalty.set(t, (tagPenalty.get(t) ?? 0) + 1);
    }
  }
  return selected;
}

function pickImageIds(belowFold: Article[]): Set<string> {
  const candidates = belowFold.filter((a) => a.imageUrl);
  if (candidates.length === 0) return new Set();
  const count = Math.min(
    candidates.length,
    IMG_MIN + Math.floor(Math.random() * (IMG_MAX - IMG_MIN + 1)),
  );
  const weighted = candidates.map((a, idx) => ({
    id: a.id,
    w: 1 / (1 + idx * 0.25) + Math.random() * 0.6,
  }));
  weighted.sort((a, b) => b.w - a.w);
  return new Set(weighted.slice(0, count).map((w) => w.id));
}

function headline(a: Article): string {
  return a.drudgeTitle || a.title;
}

function DrudgeLink({
  article,
  caps,
  red,
}: {
  article: Article;
  caps?: boolean;
  red?: boolean;
}) {
  return (
    <Link
      to={`/article/${article.id}`}
      className={`dg-link ${red ? "dg-red" : ""}`}
      style={caps ? { textTransform: "uppercase" as const } : undefined}
    >
      {headline(article)}
      {!caps && "..."}
    </Link>
  );
}

function DrudgeImage({ article, splash }: { article: Article; splash?: boolean }) {
  if (!article.imageUrl) return null;
  const dark = article.imageDark !== false;
  const cls = [
    "dg-img",
    splash && "dg-img-splash",
    dark ? "dg-img-dark" : "dg-img-light",
  ].filter(Boolean).join(" ");
  return (
    <div className="dg-img-wrap">
      <Link to={`/article/${article.id}`}>
        <img src={article.imageUrl} alt="" className={cls} />
      </Link>
    </div>
  );
}

export default function DrudgePage({ load = fetchArticles }: { load?: () => Promise<Article[]> }) {
  const [articles, setArticles] = useState<Article[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    load()
      .then(setArticles)
      .catch(console.error)
      .finally(() => setLoading(false));
  }, [load]);

  const pageArticles = useMemo(() => {
    const { tagCounts, maxCount } = buildTagAffinity(articles);
    const unread = articles.filter((a) => !a.lastReadAt);
    const scored = unread.map((a) => ({
      article: a,
      score: scoreArticle(a, tagCounts, maxCount),
    }));
    scored.sort((a, b) => b.score - a.score);
    return diverseSelect(scored, PAGE_SIZE);
  }, [articles]);

  const splash = pageArticles.slice(0, SPLASH_COUNT);
  const belowFold = pageArticles.slice(SPLASH_COUNT);

  const imageIds = useMemo(() => pickImageIds(belowFold), [belowFold]);

  const third = Math.ceil(belowFold.length / 3);
  const leftCol = belowFold.slice(0, third);
  const centerCol = belowFold.slice(third, third * 2);
  const rightCol = belowFold.slice(third * 2);

  if (loading) {
    return (
      <div className="dg-page" style={{ textAlign: "center", padding: "3rem 0" }}>
        <span style={{ opacity: 0.5 }}>loading...</span>
      </div>
    );
  }

  if (pageArticles.length === 0) {
    return (
      <div className="dg-page" style={{ textAlign: "center", padding: "3rem 0" }}>
        <span style={{ opacity: 0.5 }}>no unread articles</span>
      </div>
    );
  }

  return (
    <div className="dg-page">
      {/* Splash: above the fold */}
      <div className="dg-splash">
        {splash[0] && (
          <>
            {splash[0].imageUrl && <DrudgeImage article={splash[0]} splash />}
            <div className="dg-splash-item dg-splash-top">
              <DrudgeLink article={splash[0]} caps red />
            </div>
          </>
        )}
        {splash.slice(1).map((a) => (
          <div key={a.id} className="dg-splash-item">
            <DrudgeLink article={a} caps />
          </div>
        ))}
      </div>

      {/* BITSIN banner — the fold separator */}
      <div className="dg-banner">BITSIN</div>

      {/* Three-column grid: below the fold */}
      <div className="dg-grid">
        <div className="dg-col">
          {leftCol.map((a) => (
            <div key={a.id} className="dg-item">
              {imageIds.has(a.id) && <DrudgeImage article={a} />}
              <DrudgeLink article={a} />
            </div>
          ))}
        </div>

        <div className="dg-col dg-col-center">
          {centerCol.map((a) => (
            <div key={a.id} className="dg-item">
              {imageIds.has(a.id) && <DrudgeImage article={a} />}
              <DrudgeLink article={a} />
            </div>
          ))}
        </div>

        <div className="dg-col">
          {rightCol.map((a) => (
            <div key={a.id} className="dg-item">
              {imageIds.has(a.id) && <DrudgeImage article={a} />}
              <DrudgeLink article={a} />
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
