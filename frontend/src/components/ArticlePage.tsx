import { useState, useEffect, useCallback, useRef, useMemo } from "react";
import { useParams, Link } from "react-router-dom";
import {
  fetchArticle,
  summarize,
  extrapolate,
  chatWithArticle,
  generateTts,
  generateFastTts,
  generatePreviewTts,
  saveTtsPosition,
  generateArticleImage,
  updateLastRead,
  clearLastRead,
} from "../services/api";
import type { Article, SummaryLevel, ChatMessage } from "../types";
import LengthControl from "./LengthControl";
import AudioPlayer from "./AudioPlayer";
import SyncedText from "./SyncedText";
import SyncedHtml from "./SyncedHtml";
import { ChatHistory, ChatInput } from "./ChatBox";

function domainOf(url: string | undefined): string {
  if (!url) return "";
  try {
    const host = new URL(url).hostname;
    return host.replace(/^www\./, "");
  } catch {
    return url;
  }
}

function fmtDate(d: Date | undefined | null): string {
  if (!d) return "\u2014";
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}${m}${day}`;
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

function fmtPubDate(d: Date | undefined | null): string {
  if (!d) return "";
  return d.toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric" });
}

export default function ArticlePage() {
  const { id } = useParams<{ id: string }>();
  const [article, setArticle] = useState<Article | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [currentLevel, setCurrentLevel] = useState<SummaryLevel>("full");
  const [loadingLevel, setLoadingLevel] = useState<SummaryLevel | null>(null);
  const [loadingExtrapolation, setLoadingExtrapolation] = useState<
    "before" | "after" | null
  >(null);
  const [prependedText, setPrependedText] = useState("");
  const [appendedText, setAppendedText] = useState("");

  const [chatMessages, setChatMessages] = useState<ChatMessage[]>([]);
  const [chatLoading, setChatLoading] = useState(false);

  const [generatingImage, setGeneratingImage] = useState(false);
  const [imageError, setImageError] = useState(false);

  const [audioProgress, setAudioProgress] = useState(0);
  const [audioPlaying, setAudioPlaying] = useState(false);
  const [audioLoaded, setAudioLoaded] = useState(false);
  const [audioGenerating, setAudioGenerating] = useState(false);
  const seekRef = useRef<((fraction: number) => void) | null>(null);
  const startPlaybackRef = useRef<((fraction?: number) => Promise<void>) | null>(null);

  const handleAudioProgress = useCallback((fraction: number, playing: boolean, loaded: boolean, gen: boolean) => {
    setAudioProgress(fraction);
    setAudioPlaying(playing);
    setAudioLoaded(loaded);
    setAudioGenerating(gen);
  }, []);

  const handleTextSeek = useCallback((fraction: number) => {
    seekRef.current?.(fraction);
  }, []);

  const handleStartPlayback = useCallback((fraction: number) => {
    startPlaybackRef.current?.(fraction);
  }, []);

  const readMarkedRef = useRef(false);

  useEffect(() => {
    if (!id) return;
    readMarkedRef.current = false;
    setLoading(true);
    fetchArticle(id)
      .then((a) => {
        if (!a) setError("Article not found");
        else setArticle(a);
      })
      .catch((err) => setError(err.message))
      .finally(() => setLoading(false));
  }, [id]);

  useEffect(() => {
    if (!id || !article || readMarkedRef.current) return;
    const WPM = 200;
    const wordCount = article.fullText.split(/\s+/).length;
    const estimatedSeconds = (wordCount / WPM) * 60;
    const threshold = Math.max(15, estimatedSeconds * 0.15) * 1000;

    const timer = setTimeout(() => {
      if (!readMarkedRef.current) {
        readMarkedRef.current = true;
        updateLastRead(id).catch(console.error);
      }
    }, threshold);

    return () => clearTimeout(timer);
  }, [id, article]);

  useEffect(() => {
    if (!article || !id || article.imageUrl || generatingImage || imageError) return;
    setGeneratingImage(true);
    generateArticleImage(id)
      .then(({ imageUrl, imageDark }) => {
        setArticle((prev) => (prev ? { ...prev, imageUrl, imageDark: imageDark ?? true } : prev));
      })
      .catch((err) => {
        console.error("Auto image generation failed:", err);
        setImageError(true);
      })
      .finally(() => setGeneratingImage(false));
  }, [article, id, generatingImage, imageError]);

  const seeHtml = useMemo(() => {
    if (!article?.fullHtml) return "";
    return article.fullHtml.replace(/^\s*<h[12][^>]*>[\s\S]*?<\/h[12]>\s*/i, "");
  }, [article?.fullHtml]);

  const hearHtml = useMemo(() => {
    if (!article?.hearHtml) return "";
    return article.hearHtml.replace(/^\s*<h[12][^>]*>[\s\S]*?<\/h[12]>\s*/i, "");
  }, [article?.hearHtml]);

  const currentText = useCallback((): string => {
    if (!article) return "";
    const baseText =
      currentLevel === "full"
        ? (article.hearText || article.fullText)
        : article.summaries[currentLevel] || article.fullText;
    const parts = [prependedText, baseText, appendedText].filter(Boolean);
    return parts.join("\n\n---\n\n");
  }, [article, currentLevel, prependedText, appendedText]);

  const handleLevelChange = async (level: SummaryLevel) => {
    if (!article || !id) return;
    setCurrentLevel(level);
    setPrependedText("");
    setAppendedText("");

    if (level === "full" || article.summaries[level]) return;

    setLoadingLevel(level);
    try {
      const text = await summarize(id, level);
      setArticle((prev) =>
        prev
          ? { ...prev, summaries: { ...prev.summaries, [level]: text } }
          : prev,
      );
    } catch (err) {
      console.error("Summarize failed:", err);
      setCurrentLevel("full");
    } finally {
      setLoadingLevel(null);
    }
  };

  const handleExtrapolate = async (direction: "before" | "after") => {
    if (!article || !id) return;
    setLoadingExtrapolation(direction);
    try {
      const text = await extrapolate(id, direction);
      if (direction === "before") {
        setPrependedText((prev) =>
          prev ? text + "\n\n---\n\n" + prev : text,
        );
        setArticle((prev) =>
          prev
            ? {
                ...prev,
                extrapolations: {
                  ...prev.extrapolations,
                  before: [...prev.extrapolations.before, text],
                },
              }
            : prev,
        );
      } else {
        setAppendedText((prev) =>
          prev ? prev + "\n\n---\n\n" + text : text,
        );
        setArticle((prev) =>
          prev
            ? {
                ...prev,
                extrapolations: {
                  ...prev.extrapolations,
                  after: [...prev.extrapolations.after, text],
                },
              }
            : prev,
        );
      }
    } catch (err) {
      console.error("Extrapolate failed:", err);
    } finally {
      setLoadingExtrapolation(null);
    }
  };

  const handleChat = async (message: string) => {
    if (!article || !id) return;
    const newMessages: ChatMessage[] = [
      ...chatMessages,
      { role: "user", content: message },
    ];
    setChatMessages(newMessages);
    setChatLoading(true);
    try {
      const response = await chatWithArticle(id, newMessages, currentText());
      setChatMessages([
        ...newMessages,
        { role: "assistant", content: response },
      ]);
    } catch (err) {
      setChatMessages([
        ...newMessages,
        {
          role: "assistant",
          content: `Error: ${err instanceof Error ? err.message : "Unknown error"}`,
        },
      ]);
    } finally {
      setChatLoading(false);
    }
  };

  const handleGenerateTts = async (text: string, level: string) => {
    if (!id) throw new Error("No article ID");
    return generateTts(id, text, level);
  };

  const handleGenerateFastTts = async (text: string, level: string) => {
    if (!id) throw new Error("No article ID");
    return generateFastTts(id, text, level);
  };

  const handleGeneratePreviewTts = async (text: string, level: string) => {
    if (!id) throw new Error("No article ID");
    return generatePreviewTts(id, text, level);
  };

  const handleSaveTtsPosition = useCallback(
    (level: SummaryLevel, position: number) => {
      if (!id) return;
      saveTtsPosition(id, level, position).catch(console.error);
    },
    [id],
  );

  const handleGenerateImage = async () => {
    if (!id || !article) return;
    setGeneratingImage(true);
    setImageError(false);
    try {
      const { imageUrl, imageDark } = await generateArticleImage(id);
      setArticle((prev) => (prev ? { ...prev, imageUrl, imageDark: imageDark ?? true } : prev));
    } catch (err) {
      console.error("Image generation failed:", err);
      setImageError(true);
    } finally {
      setGeneratingImage(false);
    }
  };

  if (loading) {
    return (
      <div className="max-w-3xl mx-auto px-4 py-12">
        <div className="animate-pulse text-(--color-muted) dark:text-(--color-dark-muted)">
          Loading article...
        </div>
      </div>
    );
  }

  if (error || !article) {
    return (
      <div className="max-w-3xl mx-auto px-4 py-12">
        <p className="text-red-500 mb-4">{error || "Article not found"}</p>
        <Link
          to="/"
          className="text-(--color-accent) dark:text-(--color-dark-accent) text-sm"
        >
          &larr; Back to articles
        </Link>
      </div>
    );
  }

  const displayText = currentText();

  return (
    <>
      <main style={{ maxWidth: "48rem", marginLeft: "auto", marginRight: "auto", paddingLeft: "0.75rem", paddingRight: "0.75rem", paddingBottom: "8rem", overflowX: "hidden" }}>
        {/* Hero Image */}
        {article.imageUrl ? (
          <div
            className="hero-img"
            style={{ marginTop: "1rem", borderRadius: "0.5rem", overflow: "hidden", aspectRatio: "2 / 1" }}
          >
            <img
              src={article.imageUrl}
              alt={article.title}
              className={article.imageDark ? "ai-img-invert" : "ai-img-invert-light"}
              style={{ width: "100%", height: "100%", objectFit: "contain" }}
            />
          </div>
        ) : generatingImage ? (
          <div
            className="bg-(--color-surface-dim) dark:bg-(--color-dark-surface) animate-pulse"
            style={{ marginTop: "1rem", borderRadius: "0.5rem", overflow: "hidden", aspectRatio: "2 / 1", display: "flex", alignItems: "center", justifyContent: "center" }}
          >
            <span className="text-(--color-muted) dark:text-(--color-dark-muted)" style={{ fontSize: "0.75rem" }}>
              Generating image...
            </span>
          </div>
        ) : imageError ? (
          <div
            className="bg-(--color-surface-dim) dark:bg-(--color-dark-surface)"
            style={{ marginTop: "1rem", borderRadius: "0.5rem", overflow: "hidden", aspectRatio: "2 / 1", display: "flex", alignItems: "center", justifyContent: "center" }}
          >
            <button
              onClick={handleGenerateImage}
              className="bg-(--color-surface) dark:bg-(--color-dark-surface) border border-(--color-border) dark:border-(--color-dark-border) text-(--color-muted) dark:text-(--color-dark-muted) hover:text-(--color-ink) dark:hover:text-(--color-dark-ink) transition-all cursor-pointer"
              style={{ padding: "0.5rem 0.75rem", borderRadius: "0.5rem", fontSize: "0.75rem" }}
            >
              Retry image generation
            </button>
          </div>
        ) : null}

        {/* Title */}
        <h1
          className="font-sans font-bold article-title"
          style={{ marginTop: "1rem", marginBottom: "0.5rem", lineHeight: 1.3 }}
        >
          {article.title}
        </h1>

        {/* Source URLs */}
        {(article.sourceUrl || article.driveUrl) && (
          <div
            className="text-(--color-muted) dark:text-(--color-dark-muted)"
            style={{ marginTop: "0.375rem", marginBottom: "0.25rem", fontSize: "0.7rem", display: "flex", gap: "0.5rem", flexWrap: "wrap", alignItems: "baseline" }}
          >
            {article.sourceUrl && (
              <span>
                source:{" "}
                <a
                  href={article.sourceUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="hover:text-(--color-accent) dark:hover:text-(--color-dark-accent) transition-colors"
                  style={{ textDecoration: "underline", textUnderlineOffset: "2px" }}
                >
                  {domainOf(article.sourceUrl)}
                </a>
              </span>
            )}
            {article.driveUrl && (
              <span style={{ opacity: 0.6 }}>
                pdf:{" "}
                <a
                  href={article.driveUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="hover:text-(--color-accent) dark:hover:text-(--color-dark-accent) transition-colors"
                  style={{ textDecoration: "underline", textUnderlineOffset: "2px" }}
                >
                  {domainOf(article.driveUrl)}
                </a>
              </span>
            )}
          </div>
        )}

        {/* Timestamps */}
        <div
          className="text-(--color-muted) dark:text-(--color-dark-muted) font-mono"
          style={{ marginTop: "0.25rem", marginBottom: "0.75rem", fontSize: "0.65rem", letterSpacing: "0.025em", display: "flex", alignItems: "center", gap: "0.375rem", flexWrap: "wrap" }}
        >
          {article.publishedAt && (
            <>
              <span>published {fmtDate(article.publishedAt)}</span>
              <span style={{ opacity: 0.4 }}>|</span>
            </>
          )}
          <span>uploaded {fmtDateTime(article.uploadedAt)}</span>
          <span style={{ opacity: 0.4 }}>|</span>
          <span style={{ display: "inline-flex", alignItems: "center", gap: "0.25rem" }}>
            <input
              type="checkbox"
              checked={!!article.lastReadAt}
              onChange={(e) => {
                const checked = e.target.checked;
                if (checked) {
                  updateLastRead(article.id).then(() =>
                    setArticle((prev) => prev ? { ...prev, lastReadAt: new Date() } : prev)
                  ).catch(console.error);
                } else {
                  readMarkedRef.current = false;
                  clearLastRead(article.id).then(() =>
                    setArticle((prev) => prev ? { ...prev, lastReadAt: undefined } : prev)
                  ).catch(console.error);
                }
              }}
              style={{ width: "0.65rem", height: "0.65rem", cursor: "pointer", filter: "grayscale(1)", opacity: 0.7 }}
            />
            lastread {fmtDateTime(article.lastReadAt)}
          </span>
        </div>

        {/* Article Content */}
        {loadingLevel ? (
          <article className="article-prose" style={{ marginTop: "1rem" }}>
            <div className="py-12 text-center">
              <div className="inline-block animate-pulse text-(--color-muted) dark:text-(--color-dark-muted)">
                Generating summary...
              </div>
            </div>
          </article>
        ) : currentLevel === "full" && seeHtml ? (
          <div style={{ marginTop: "1rem" }}>
            <SyncedHtml
              html={seeHtml}
              progress={audioProgress}
              isPlaying={audioPlaying}
              audioLoaded={audioLoaded}
              generating={audioGenerating}
              onSeek={handleTextSeek}
              onStartPlayback={handleStartPlayback}
            />
          </div>
        ) : (
          <div style={{ marginTop: "1rem" }}>
            <SyncedText
              text={displayText}
              progress={audioProgress}
              isPlaying={audioPlaying}
              audioLoaded={audioLoaded}
              generating={audioGenerating}
              onSeek={handleTextSeek}
              onStartPlayback={handleStartPlayback}
            />
          </div>
        )}

        {/* Tags */}
        {article.tags.length > 0 && (
          <div
            className="border-t border-(--color-border) dark:border-(--color-dark-border)"
            style={{ display: "flex", gap: "0.375rem", flexWrap: "wrap", marginTop: "1.5rem", paddingTop: "0.75rem" }}
          >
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

        {/* Chat History (inline in reading flow) */}
        {(chatMessages.length > 0 || chatLoading) && (
          <div
            className="border-t border-(--color-border) dark:border-(--color-dark-border)"
            style={{ marginTop: "1.5rem", paddingTop: "0.75rem" }}
          >
            <ChatHistory messages={chatMessages} loading={chatLoading} />
          </div>
        )}

        {/* Back link */}
        <div
          className="border-t border-(--color-border) dark:border-(--color-dark-border)"
          style={{ marginTop: "1.5rem", paddingTop: "0.75rem" }}
        >
          <Link
            to="/"
            className="text-(--color-accent) dark:text-(--color-dark-accent) hover:underline"
            style={{ fontSize: "0.8rem" }}
          >
            &larr; Back to reading list
          </Link>
        </div>
      </main>

      {/* Fixed Footer */}
      <footer
        className="bg-(--color-paper)/95 dark:bg-(--color-dark-paper)/95 border-t border-(--color-border) dark:border-(--color-dark-border)"
        style={{
          position: "fixed",
          bottom: 0,
          left: 0,
          right: 0,
          zIndex: 50,
          backdropFilter: "blur(12px)",
          WebkitBackdropFilter: "blur(12px)",
        }}
      >
        <div style={{ maxWidth: "48rem", marginLeft: "auto", marginRight: "auto", paddingLeft: "0.75rem", paddingRight: "0.75rem", paddingTop: "0.5rem", paddingBottom: "0.5rem", display: "flex", flexDirection: "column", gap: "0.375rem" }}>
          {/* Row 1: Length + Audio controls — one line on desktop, wraps on mobile */}
          <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "0.5rem" }}>
            <LengthControl
              currentLevel={currentLevel}
              onLevelChange={handleLevelChange}
              onExtrapolate={handleExtrapolate}
              loadingLevel={loadingLevel}
              loadingExtrapolation={loadingExtrapolation}
            />
            <div style={{ marginLeft: "auto" }}>
              <AudioPlayer
                articleId={article.id}
                currentText={displayText}
                currentLevel={currentLevel}
                savedPosition={article.ttsLastPosition[currentLevel] || 0}
                onGenerateTts={handleGenerateTts}
                onGenerateFastTts={handleGenerateFastTts}
                onGeneratePreviewTts={handleGeneratePreviewTts}
                onSavePosition={handleSaveTtsPosition}
                onProgress={handleAudioProgress}
                seekFractionRef={seekRef}
                startPlaybackRef={startPlaybackRef}
              />
            </div>
          </div>

          {/* Row 2: Chat input */}
          <ChatInput
            onSend={handleChat}
            loading={chatLoading}
            placeholder="Ask about this article..."
          />
        </div>
      </footer>
    </>
  );
}
