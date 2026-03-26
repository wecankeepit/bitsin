import { useState, useEffect, useRef, useCallback, useMemo } from "react";
import { useNavigate } from "react-router-dom";
import { fetchArticles, syncDrive, bulkSync, generateArticleImage, updateLastRead, clearLastRead } from "../services/api";
import type { Article } from "../types";

type SortField = "title" | "source" | "published" | "uploaded" | "lastread";
type SortDir = "asc" | "desc";
interface SortCriterion { field: SortField; dir: SortDir }

const DEFAULT_DIR: Record<SortField, SortDir> = {
  title: "asc",
  source: "asc",
  published: "desc",
  uploaded: "desc",
  lastread: "desc",
};

function fmtDate(d: Date | undefined | null): string {
  if (!d) return "\u2014";
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}${m}${day}`;
}

function domainOf(url: string | undefined): string {
  if (!url) return "";
  try {
    const host = new URL(url).hostname;
    return host.replace(/^www\./, "");
  } catch {
    return url;
  }
}

function fmtDateTime(d: Date | undefined | null): string {
  if (!d) return "\u2014";
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  const h = String(d.getHours()).padStart(2, "0");
  const min = String(d.getMinutes()).padStart(2, "0");
  return `${y}${m}${day}-${h}${min}`;
}

function getDateField(a: Article, field: SortField): Date | undefined {
  switch (field) {
    case "published": return a.publishedAt;
    case "uploaded": return a.uploadedAt;
    case "lastread": return a.lastReadAt;
    default: return undefined;
  }
}

function sortArticles(articles: Article[], criteria: SortCriterion[]): Article[] {
  return [...articles].sort((a, b) => {
    for (const { field, dir } of criteria) {
      let cmp = 0;
      switch (field) {
        case "title":
          cmp = a.title.localeCompare(b.title);
          break;
        case "source":
          cmp = (a.sourceUrl || "").localeCompare(b.sourceUrl || "");
          break;
        case "published":
        case "uploaded":
        case "lastread": {
          const av = getDateField(a, field);
          const bv = getDateField(b, field);
          if (!av && !bv) { cmp = 0; break; }
          if (!av) return 1;   // missing → end
          if (!bv) return -1;  // missing → end
          cmp = av.getTime() - bv.getTime();
          break;
        }
      }
      if (cmp !== 0) return dir === "asc" ? cmp : -cmp;
    }
    return 0;
  });
}

export default function ArticleList() {
  const navigate = useNavigate();
  const [articles, setArticles] = useState<Article[]>([]);
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [bulkStatus, setBulkStatus] = useState<string | null>(null);
  const [syncStatus, setSyncStatus] = useState<string | null>(null);
  const [generatingImages, setGeneratingImages] = useState<Set<string>>(new Set());
  const triggeredRef = useRef<Set<string>>(new Set());

  type ReadFilter = "all" | "read" | "unread";
  const FILTER_CYCLE: ReadFilter[] = ["all", "read", "unread"];
  const FILTER_LABEL: Record<ReadFilter, string> = { all: "All", read: "Read", unread: "Unread" };

  const [sortMode, setSortMode] = useState(false);
  const [sortCriteria, setSortCriteria] = useState<SortCriterion[]>([
    { field: "uploaded", dir: "desc" },
  ]);
  const [readFilter, setReadFilter] = useState<ReadFilter>("unread");

  const filtered = useMemo(() => {
    if (readFilter === "all") return articles;
    return articles.filter((a) =>
      readFilter === "read" ? !!a.lastReadAt : !a.lastReadAt,
    );
  }, [articles, readFilter]);

  const sorted = useMemo(
    () => sortArticles(filtered, sortCriteria),
    [filtered, sortCriteria],
  );

  const addSortField = useCallback((field: SortField) => {
    setSortCriteria((prev) => {
      if (prev.some((c) => c.field === field)) return prev;
      return [...prev, { field, dir: DEFAULT_DIR[field] }];
    });
  }, []);

  const removeSortField = useCallback((field: SortField) => {
    setSortCriteria((prev) => prev.filter((c) => c.field !== field));
  }, []);

  const toggleDir = useCallback((field: SortField) => {
    setSortCriteria((prev) =>
      prev.map((c) =>
        c.field === field
          ? { ...c, dir: c.dir === "asc" ? "desc" : "asc" }
          : c,
      ),
    );
  }, []);

  const triggerImageGeneration = useCallback((article: Article) => {
    if (article.imageUrl || triggeredRef.current.has(article.id)) return;
    triggeredRef.current.add(article.id);

    setGeneratingImages((prev) => new Set(prev).add(article.id));

    generateArticleImage(article.id)
      .then(({ imageUrl, imageDark }) => {
        setArticles((prev) =>
          prev.map((a) => (a.id === article.id ? { ...a, imageUrl, imageDark: imageDark ?? true } : a)),
        );
      })
      .catch((err) => {
        console.error(`Image generation failed for ${article.id}:`, err);
      })
      .finally(() => {
        setGeneratingImages((prev) => {
          const next = new Set(prev);
          next.delete(article.id);
          return next;
        });
      });
  }, []);

  useEffect(() => {
    fetchArticles()
      .then((fetched) => {
        setArticles(fetched);
        for (const article of fetched) {
          triggerImageGeneration(article);
        }
      })
      .catch(console.error)
      .finally(() => setLoading(false));
  }, [triggerImageGeneration]);

  const handleSync = async () => {
    setSyncing(true);
    setSyncStatus("Scanning GDrive…");
    try {
      const result = await syncDrive();
      const found = result.found ?? (result.added.length + (result.remaining ?? 0));
      if (found === 0) {
        setSyncStatus("No new files found");
      } else {
        setSyncStatus(
          `Found ${found} new file${found !== 1 ? "s" : ""}` +
          (result.added.length > 0 ? ` · ${result.added.length} processed` : "") +
          (result.errors.length > 0 ? ` · ${result.errors.length} failed` : "") +
          ((result.remaining ?? 0) > 0 ? ` · ${result.remaining} queued` : "")
        );
      }
      if (result.added.length > 0) {
        const refreshed = await fetchArticles();
        setArticles(refreshed);
        for (const article of refreshed) {
          triggerImageGeneration(article);
        }
      }
      if (result.errors.length > 0) {
        console.error("Sync errors:", result.errors);
      }
      setTimeout(() => setSyncStatus(null), 8000);
    } catch (err) {
      console.error("Sync failed:", err);
      setSyncStatus("Sync failed — check console");
      setTimeout(() => setSyncStatus(null), 8000);
    } finally {
      setSyncing(false);
    }
  };

  const handleBulkSync = async () => {
    setSyncing(true);
    let totalAdded = 0;
    let totalErrors = 0;
    let batch = 0;
    const TARGET = 100;
    const BATCH_SIZE = 10;

    try {
      while (totalAdded + totalErrors < TARGET) {
        batch++;
        setBulkStatus(`Batch ${batch}: processing up to ${BATCH_SIZE} PDFs...`);
        try {
          const result = await bulkSync(500, BATCH_SIZE);
          totalAdded += result.added.length;
          totalErrors += result.errors.length;
          setBulkStatus(
            `Batch ${batch} done: +${result.added.length} added, ${result.errors.length} errors. ` +
            `Total: ${totalAdded} added. ${result.remaining ?? "?"} remaining on Drive.`
          );

          if (result.added.length === 0 && result.errors.length === 0) break;
          if ((result.remaining ?? 0) === 0) break;
        } catch (batchErr) {
          console.error(`Batch ${batch} failed:`, batchErr);
          setBulkStatus(
            `Batch ${batch} failed (may have partially succeeded). Total so far: ${totalAdded}. Continuing...`
          );
        }
      }

      const refreshed = await fetchArticles();
      setArticles(refreshed);
      for (const article of refreshed) {
        triggerImageGeneration(article);
      }
      setBulkStatus(`Done! Imported ${totalAdded} articles across ${batch} batch(es).`);
    } catch (err) {
      console.error("Bulk sync failed:", err);
      setBulkStatus(`Failed at batch ${batch}. Imported ${totalAdded} so far. Check console.`);
    } finally {
      setSyncing(false);
    }
  };

  const sortableClick = (e: React.MouseEvent, field: SortField) => {
    if (!sortMode) return;
    e.preventDefault();
    e.stopPropagation();
    addSortField(field);
  };

  const sortableClass = sortMode
    ? "cursor-pointer underline decoration-dashed decoration-(--color-accent) dark:decoration-(--color-dark-accent) underline-offset-2"
    : "";

  if (loading) {
    return (
      <div className="max-w-4xl mx-auto px-4 py-12">
        <div className="animate-pulse text-(--color-muted) dark:text-(--color-dark-muted)">
          Loading articles...
        </div>
      </div>
    );
  }

  return (
    <div className="page-container" style={{ paddingTop: "1.5rem", paddingBottom: "2rem" }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "0.75rem", marginBottom: "1rem" }}>
        <h2 className="font-sans font-bold" style={{ fontSize: "1.25rem" }}>Reading List</h2>
        <div style={{ display: "flex", alignItems: "center", gap: "0.5rem", flexShrink: 0 }}>
          <button
            onClick={() => setReadFilter((p) => FILTER_CYCLE[(FILTER_CYCLE.indexOf(p) + 1) % FILTER_CYCLE.length])}
            className={`inline-flex items-center gap-1 rounded-lg font-medium cursor-pointer transition-all ${
              readFilter !== "all"
                ? "bg-(--color-accent) dark:bg-(--color-dark-accent) text-white"
                : "bg-(--color-surface-dim) dark:bg-(--color-dark-surface) hover:opacity-80"
            }`}
            style={{ padding: "0.375rem 0.625rem", fontSize: "0.75rem" }}
          >
            <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="currentColor" style={{ width: "0.875rem", height: "0.875rem" }}>
              <path d="M1.5 1.5A.5.5 0 0 1 2 1h12a.5.5 0 0 1 .5.5v2a.5.5 0 0 1-.128.334L10 8.692V13.5a.5.5 0 0 1-.342.474l-3 1A.5.5 0 0 1 6 14.5V8.692L1.628 3.834A.5.5 0 0 1 1.5 3.5v-2z"/>
            </svg>
            {FILTER_LABEL[readFilter]}
          </button>
          <button
            onClick={() => setSortMode((p) => !p)}
            className={`inline-flex items-center gap-1 rounded-lg font-medium cursor-pointer transition-all ${
              sortMode
                ? "bg-(--color-accent) dark:bg-(--color-dark-accent) text-white"
                : "bg-(--color-surface-dim) dark:bg-(--color-dark-surface) hover:opacity-80"
            }`}
            style={{ padding: "0.375rem 0.625rem", fontSize: "0.75rem" }}
          >
            <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="currentColor" style={{ width: "0.875rem", height: "0.875rem" }}>
              <path d="M4 2a.5.5 0 0 1 .5.5v9.793l1.146-1.147a.5.5 0 0 1 .708.708l-2 2a.5.5 0 0 1-.708 0l-2-2a.5.5 0 0 1 .708-.708L3.5 12.293V2.5A.5.5 0 0 1 4 2zm4 1a.5.5 0 0 0 0 1h5a.5.5 0 0 0 0-1H8zm0 3a.5.5 0 0 0 0 1h3a.5.5 0 0 0 0-1H8zm0 3a.5.5 0 0 0 0 1h1a.5.5 0 0 0 0-1H8z"/>
            </svg>
            Sort
          </button>
          <button
            onClick={handleSync}
            disabled={syncing}
            className="inline-flex items-center bg-(--color-surface-dim) dark:bg-(--color-dark-surface) rounded-lg font-medium cursor-pointer hover:opacity-80 transition-opacity disabled:opacity-50 disabled:cursor-not-allowed"
            style={{ padding: "0.375rem 0.75rem", fontSize: "0.75rem" }}
          >
            {syncing ? "Syncing..." : "Update"}
          </button>
          <button
            onClick={handleBulkSync}
            disabled={syncing}
            className="inline-flex items-center bg-(--color-surface-dim) dark:bg-(--color-dark-surface) rounded-lg font-medium cursor-pointer hover:opacity-80 transition-opacity disabled:opacity-50 disabled:cursor-not-allowed"
            style={{ padding: "0.375rem 0.75rem", fontSize: "0.75rem" }}
          >
            Backfill 100
          </button>
        </div>
      </div>

      {/* Sync status */}
      {syncStatus && (
        <div
          className="text-(--color-muted) dark:text-(--color-dark-muted) bg-(--color-surface-dim) dark:bg-(--color-dark-surface-dim) font-mono"
          style={{ padding: "0.5rem 0.75rem", borderRadius: "0.5rem", fontSize: "0.7rem", marginBottom: "0.75rem" }}
        >
          {syncStatus}
        </div>
      )}

      {/* Bulk sync status */}
      {bulkStatus && (
        <div
          className="text-(--color-muted) dark:text-(--color-dark-muted) bg-(--color-surface-dim) dark:bg-(--color-dark-surface-dim) font-mono"
          style={{ padding: "0.5rem 0.75rem", borderRadius: "0.5rem", fontSize: "0.7rem", marginBottom: "0.75rem" }}
        >
          {bulkStatus}
        </div>
      )}

      {/* Sort breadcrumbs */}
      {sortCriteria.length > 0 && (
        <div className="flex items-center gap-1.5 mb-4 flex-wrap text-xs">
          <span className="text-(--color-muted) dark:text-(--color-dark-muted) mr-0.5">sort:</span>
          {sortCriteria.map((c) => (
            <span
              key={c.field}
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-(--color-surface-dim) dark:bg-(--color-dark-surface-dim) text-(--color-ink) dark:text-(--color-dark-ink)"
            >
              <button
                onClick={() => toggleDir(c.field)}
                className="hover:text-(--color-accent) dark:hover:text-(--color-dark-accent) transition-colors cursor-pointer"
              >
                {c.field} {c.dir === "asc" ? "\u2191" : "\u2193"}
              </button>
              <button
                onClick={() => removeSortField(c.field)}
                className="ml-0.5 text-(--color-muted) dark:text-(--color-dark-muted) hover:text-red-500 transition-colors cursor-pointer leading-none"
              >
                &times;
              </button>
            </span>
          ))}
        </div>
      )}

      {articles.length === 0 ? (
        <p className="text-(--color-muted) dark:text-(--color-dark-muted) text-center py-16">
          No articles yet. Add PDFs to your Drive folder and tap Update.
        </p>
      ) : (
        <div style={{ display: "grid", gap: "0.75rem" }}>
          {sorted.map((article) => (
            <div
              key={article.id}
              role={sortMode ? undefined : "link"}
              tabIndex={0}
              onClick={() => { if (!sortMode) navigate(`/article/${article.id}`); }}
              onKeyDown={(e) => { if (!sortMode && e.key === "Enter") navigate(`/article/${article.id}`); }}
              className={`group rounded-xl bg-(--color-surface) dark:bg-(--color-dark-surface) border border-(--color-border) dark:border-(--color-dark-border) hover:border-(--color-accent) dark:hover:border-(--color-dark-accent) transition-colors ${sortMode ? "" : "cursor-pointer"}`}
              style={{ padding: "0.75rem", overflow: "hidden" }}
            >
                <div style={{ display: "flex", gap: "0.75rem", overflow: "hidden" }}>
                  {article.imageUrl ? (
                    <img
                      src={article.imageUrl}
                      alt=""
                      className={`card-thumb ${article.imageDark ? "ai-img-invert" : "ai-img-invert-light"}`}
                    />
                  ) : generatingImages.has(article.id) ? (
                    <div className="card-thumb bg-(--color-surface-dim) dark:bg-(--color-dark-surface-dim) animate-pulse" />
                  ) : null}
                  <div style={{ minWidth: 0, flex: "1 1 0%", overflow: "hidden" }}>
                    <h3
                      className={`font-sans font-semibold card-title group-hover:text-(--color-accent) dark:group-hover:text-(--color-dark-accent) transition-colors ${sortableClass}`}
                      style={{ fontSize: "0.95rem", marginBottom: "0.25rem" }}
                      onClick={(e) => sortableClick(e, "title")}
                    >
                      {article.title}
                    </h3>
                    {(article.sourceUrl || article.driveUrl) && (
                      <p
                        className={`text-(--color-muted) dark:text-(--color-dark-muted) card-url ${sortableClass}`}
                        style={{ fontSize: "0.7rem", marginBottom: "0.375rem", display: "flex", gap: "0.375rem", flexWrap: "wrap" }}
                        onClick={(e) => sortableClick(e, "source")}
                      >
                        {article.sourceUrl && (
                          <a href={article.sourceUrl} target="_blank" rel="noopener noreferrer" className="hover:text-(--color-accent) dark:hover:text-(--color-dark-accent) transition-colors" style={{ textDecoration: "underline", textUnderlineOffset: "2px" }} onClick={(e) => e.stopPropagation()}>
                            {domainOf(article.sourceUrl)}
                          </a>
                        )}
                        {article.driveUrl && (
                          <a href={article.driveUrl} target="_blank" rel="noopener noreferrer" className="hover:text-(--color-accent) dark:hover:text-(--color-dark-accent) transition-colors" style={{ textDecoration: "underline", textUnderlineOffset: "2px", opacity: 0.6 }} onClick={(e) => e.stopPropagation()}>
                            {domainOf(article.driveUrl)}
                          </a>
                        )}
                      </p>
                    )}
                    <p
                      className="text-(--color-muted) dark:text-(--color-dark-muted) card-preview"
                    >
                      {article.fullText.slice(0, 200)}...
                    </p>
                    {article.tags.length > 0 && (
                      <div style={{ display: "flex", gap: "0.25rem", marginTop: "0.375rem", flexWrap: "wrap" }}>
                        {article.tags.map((tag) => (
                          <span
                            key={tag}
                            className="bg-(--color-surface-dim) dark:bg-(--color-dark-surface-dim) text-(--color-muted) dark:text-(--color-dark-muted)"
                            style={{ fontSize: "0.625rem", padding: "0.125rem 0.5rem", borderRadius: "9999px" }}
                          >
                            {tag}
                          </span>
                        ))}
                      </div>
                    )}
                    {/* Timestamps */}
                    <div
                      className="text-(--color-muted) dark:text-(--color-dark-muted) font-mono"
                      style={{ marginTop: "0.375rem", paddingTop: "0.375rem", borderTop: "1px solid rgba(128,128,128,0.15)", fontSize: "0.6rem", letterSpacing: "0.025em" }}
                    >
                      <div className="ts-desktop">
                        <span
                          className={sortableClass}
                          onClick={(e) => sortableClick(e, "published")}
                        >
                          published {fmtDate(article.publishedAt)}
                        </span>
                        <span style={{ opacity: 0.4 }}>|</span>
                        <span
                          className={sortableClass}
                          onClick={(e) => sortableClick(e, "uploaded")}
                        >
                          uploaded {fmtDateTime(article.uploadedAt)}
                        </span>
                        <span style={{ opacity: 0.4 }}>|</span>
                        <span
                          className={sortableClass}
                          onClick={(e) => sortableClick(e, "lastread")}
                          style={{ display: "inline-flex", alignItems: "center", gap: "0.25rem" }}
                        >
                          <input
                            type="checkbox"
                            checked={!!article.lastReadAt}
                            onChange={(e) => {
                              e.stopPropagation();
                              const checked = e.target.checked;
                              const aid = article.id;
                              if (checked) {
                                updateLastRead(aid).then(() =>
                                  setArticles((prev) => prev.map((a) => a.id === aid ? { ...a, lastReadAt: new Date() } : a))
                                ).catch(console.error);
                              } else {
                                clearLastRead(aid).then(() =>
                                  setArticles((prev) => prev.map((a) => a.id === aid ? { ...a, lastReadAt: undefined } : a))
                                ).catch(console.error);
                              }
                            }}
                            onClick={(e) => e.stopPropagation()}
                            style={{ width: "0.65rem", height: "0.65rem", cursor: "pointer", filter: "grayscale(1)", opacity: 0.7 }}
                          />
                          lastread {fmtDateTime(article.lastReadAt)}
                        </span>
                      </div>
                      <div className="ts-mobile">
                        <span
                          className={sortableClass}
                          onClick={(e) => sortableClick(e, "published")}
                        >
                          pub {fmtDate(article.publishedAt)}
                        </span>
                        <span
                          className={sortableClass}
                          onClick={(e) => sortableClick(e, "uploaded")}
                        >
                          up {fmtDateTime(article.uploadedAt)}
                        </span>
                        <span
                          className={sortableClass}
                          onClick={(e) => sortableClick(e, "lastread")}
                          style={{ display: "inline-flex", alignItems: "center", gap: "0.2rem" }}
                        >
                          <input
                            type="checkbox"
                            checked={!!article.lastReadAt}
                            onChange={(e) => {
                              e.stopPropagation();
                              const checked = e.target.checked;
                              const aid = article.id;
                              if (checked) {
                                updateLastRead(aid).then(() =>
                                  setArticles((prev) => prev.map((a) => a.id === aid ? { ...a, lastReadAt: new Date() } : a))
                                ).catch(console.error);
                              } else {
                                clearLastRead(aid).then(() =>
                                  setArticles((prev) => prev.map((a) => a.id === aid ? { ...a, lastReadAt: undefined } : a))
                                ).catch(console.error);
                              }
                            }}
                            onClick={(e) => e.stopPropagation()}
                            style={{ width: "0.6rem", height: "0.6rem", cursor: "pointer", filter: "grayscale(1)", opacity: 0.7 }}
                          />
                          read {fmtDateTime(article.lastReadAt)}
                        </span>
                      </div>
                    </div>
                  </div>
                </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
