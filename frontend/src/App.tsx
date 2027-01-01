import { useState, useEffect } from "react";
import { Routes, Route, Navigate, useLocation, useMatch, Link } from "react-router-dom";
import { onAuthStateChanged, signInWithCustomToken, getRedirectResult, type User } from "firebase/auth";
import { useRegisterSW } from "virtual:pwa-register/react";
import { auth } from "./firebase";
import { useOnline } from "./hooks/useOnline";
import { useFocusMode, setFocusMode } from "./hooks/useFocusMode";
import LoginPage from "./components/LoginPage";
import ArticleList from "./components/ArticleList";
import ArticlePage from "./components/ArticlePage";
import DrudgePage from "./components/DrudgePage";
import SavePage, { GetBookmark } from "./components/SavePage";
import SamplePage from "./components/SamplePage";
import SettingsPage from "./components/SettingsPage";
import ShareControl from "./components/ShareControl";
import { showBox } from "./box";
import { signOutHere } from "./services/api";

const FRONTPAGES = [
  { path: "/", label: "list" },
  { path: "/drudge", label: "drudge" },
] as const;

function Nav() {
  const { pathname } = useLocation();
  return (
    <nav style={{ display: "flex", alignItems: "baseline", gap: "1.625rem", overflow: "auto", whiteSpace: "nowrap" }}>
      <Link to="/" data-story="site" className="font-sans font-bold" style={{ fontSize: "1rem", letterSpacing: "-0.025em", textDecoration: "none" }}>
        bitsin
      </Link>
      {FRONTPAGES.filter((f) => f.path !== "/").map((fp) => {
        const active = pathname === fp.path;
        return (
          <Link
            key={fp.path}
            to={fp.path}
            data-story="front-pages"
            className={`font-sans transition-colors ${active ? "text-(--color-ink) dark:text-(--color-dark-ink)" : "text-(--color-muted) dark:text-(--color-dark-muted) hover:text-(--color-ink) dark:hover:text-(--color-dark-ink)"}`}
            style={{ fontSize: "0.8rem", textDecoration: "none" }}
          >
            {fp.label}
          </Link>
        );
      })}
    </nav>
  );
}

export default function App() {
  const online = useOnline();
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);
  const [dark, setDark] = useState(() => {
    if (typeof window !== "undefined") {
      return window.matchMedia("(prefers-color-scheme: dark)").matches;
    }
    return false;
  });

  type TextSize = "small" | "medium" | "large";
  const TEXT_SIZES: TextSize[] = ["small", "medium", "large"];
  const [textSize, setTextSize] = useState<TextSize>("medium");

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const token = params.get("__token");
    if (token && !auth.currentUser) {
      signInWithCustomToken(auth, token).catch(console.error);
    }
    getRedirectResult(auth).catch((err) => {
      console.warn("getRedirectResult failed:", err?.code, err?.message);
    });
  }, []);

  useEffect(() => {
    return onAuthStateChanged(auth, (u) => { setUser(u); setLoading(false); });
  }, []);

  const articleMatch = useMatch("/article/:id");
  const sample = useMatch("/sample");
  const saving = useMatch("/save"), bookmarking = useMatch("/bookmark");
  const focusPref = useFocusMode();
  const focus = focusPref && !!articleMatch;

  // Focus mode hides the prompt box too.
  useEffect(() => { showBox(!focus); }, [focus]);

  // Service-worker update: prompt, never auto-apply. Applying calls
  // skipWaiting + reload, which would kill playback mid-sentence.
  const {
    needRefresh: [needRefresh, setNeedRefresh],
    updateServiceWorker,
  } = useRegisterSW({
    onRegisterError: (err) => console.warn("Service worker registration failed:", err),
  });

  useEffect(() => {
    document.documentElement.classList.toggle("dark", dark);
  }, [dark]);

  useEffect(() => {
    if (textSize === "medium") {
      document.documentElement.removeAttribute("data-text-size");
    } else {
      document.documentElement.setAttribute("data-text-size", textSize);
    }
  }, [textSize]);

  const cycleTextSize = () => {
    setTextSize((prev) => {
      const idx = TEXT_SIZES.indexOf(prev);
      return TEXT_SIZES[(idx + 1) % TEXT_SIZES.length];
    });
  };


  const focusBtn = articleMatch ? (
    <button
      data-story="focus"
      onClick={() => setFocusMode(true)}
      className="text-(--color-muted) dark:text-(--color-dark-muted) hover:text-(--color-ink) dark:hover:text-(--color-dark-ink) transition-colors"
      style={{ display: "flex", alignItems: "center" }}
      title="Focus mode: hide the bars (and go fullscreen where the browser allows)"
      aria-label="Focus mode"
    >
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <polyline points="15 3 21 3 21 9" /><polyline points="9 21 3 21 3 15" />
        <line x1="21" y1="3" x2="14" y2="10" /><line x1="3" y1="21" x2="10" y2="14" />
      </svg>
    </button>
  ) : null;

  const textSizeBtn = (
    <button
      onClick={cycleTextSize}
      className="text-(--color-muted) dark:text-(--color-dark-muted) hover:text-(--color-ink) dark:hover:text-(--color-dark-ink) transition-colors"
      style={{ fontSize: "0.75rem", display: "flex", alignItems: "baseline", gap: "1px", fontWeight: 500 }}
      title={`Text size: ${textSize}`}
    >
      <span style={{ fontSize: textSize === "small" ? "0.7rem" : "0.6rem", opacity: textSize === "small" ? 1 : 0.4 }}>A</span>
      <span style={{ fontSize: textSize === "medium" ? "0.85rem" : "0.75rem", opacity: textSize === "medium" ? 1 : 0.4 }}>A</span>
      <span style={{ fontSize: textSize === "large" ? "1rem" : "0.9rem", opacity: textSize === "large" ? 1 : 0.4 }}>A</span>
    </button>
  );

  const darkBtn = (
    <button
      data-story="top-bar"
      onClick={() => setDark(!dark)}
      className="text-(--color-muted) dark:text-(--color-dark-muted) hover:text-(--color-ink) dark:hover:text-(--color-dark-ink) transition-colors"
      style={{ fontSize: "0.75rem", marginRight: "0.75rem" }}
    >
      {dark ? "Light" : "Dark"}
    </button>
  );

  const offlineBadge = !online ? (
    <span
      title="Offline — only what's stored on this device is available"
      className="text-(--color-muted) dark:text-(--color-dark-muted)"
      style={{
        fontSize: "0.6rem",
        letterSpacing: "0.05em",
        textTransform: "uppercase",
        border: "1px solid currentColor",
        borderRadius: "9999px",
        padding: "0.05rem 0.35rem",
        opacity: 0.8,
        whiteSpace: "nowrap",
      }}
    >
      offline
    </span>
  ) : null;

  const updateBadge = needRefresh ? (
    <span style={{ display: "inline-flex", alignItems: "center", gap: "0.2rem" }}>
      <button
        onClick={() => updateServiceWorker(true)}
        title="A new version is ready. Reloading now will interrupt playback."
        style={{
          fontSize: "0.6rem",
          letterSpacing: "0.05em",
          textTransform: "uppercase",
          border: "1px solid currentColor",
          borderRadius: "9999px",
          padding: "0.05rem 0.35rem",
          cursor: "pointer",
          whiteSpace: "nowrap",
        }}
        className="text-(--color-accent) dark:text-(--color-dark-accent)"
      >
        reload
      </button>
      <button
        onClick={() => setNeedRefresh(false)}
        title="Later"
        className="text-(--color-muted) dark:text-(--color-dark-muted)"
        style={{ fontSize: "0.7rem", lineHeight: 1, cursor: "pointer" }}
      >
        &times;
      </button>
    </span>
  ) : null;

  // For everybody: a page can be cleaned and printed without an account, and saving it signs in.
  if (saving || bookmarking) {
    return (
      <div className="screen bg-(--color-paper) dark:bg-(--color-dark-paper) text-(--color-ink) dark:text-(--color-dark-ink)">
        {saving ? <SavePage user={user} /> : <GetBookmark />}
      </div>
    );
  }

  if (loading) {
    return (
      <div className="screen flex items-center justify-center bg-(--color-paper) dark:bg-(--color-dark-paper)">
        <div className="animate-pulse text-(--color-muted) dark:text-(--color-dark-muted) text-lg font-sans">
          bitsin
        </div>
      </div>
    );
  }

  // Public shared-article view: somebody who isn't signed in opens a direct /article/:id link.
  // The Firestore read only succeeds if the owner turned sharing on; otherwise
  // ArticlePage renders its own "not shared" message.
  if (articleMatch && !user) {
    return (
      <div className="screen bg-(--color-paper) dark:bg-(--color-dark-paper) text-(--color-ink) dark:text-(--color-dark-ink)">
        <header data-public className="sticky top-0 z-40 backdrop-blur-md bg-(--color-paper)/80 dark:bg-(--color-dark-paper)/80 border-b border-(--color-border) dark:border-(--color-dark-border)" style={focus ? { display: "none" } : undefined}>
          <div style={{ maxWidth: "56rem", marginLeft: "auto", marginRight: "auto", paddingLeft: "0.75rem", paddingRight: "0.75rem", height: "2.75rem", display: "flex", alignItems: "center", justifyContent: "space-between" }}>
            <span data-story="site" className="font-sans font-bold" style={{ fontSize: "1rem", letterSpacing: "-0.025em" }}>bitsin</span>
            <div style={{ display: "flex", alignItems: "center", gap: "0.75rem" }}>
              {updateBadge}
              {offlineBadge}
              {focusBtn}
              {textSizeBtn}
              {darkBtn}
            </div>
          </div>
        </header>
        <Routes>
          <Route path="/article/:id" element={<ArticlePage publicView />} />
        </Routes>
      </div>
    );
  }

  if (sample) return <SamplePage />;

  if (!user) {
    return <LoginPage />;
  }

  // Anyone can make up an email address, so a library needs a confirmed one, as every Google account has.
  if (!user.emailVerified) {
    return (
      <div className="screen flex items-center justify-center bg-(--color-paper) dark:bg-(--color-dark-paper)">
        <div className="text-center max-w-sm px-6" data-public>
          <h1 className="font-sans font-bold text-4xl tracking-tight text-(--color-ink) dark:text-(--color-dark-ink) mb-2">bitsin</h1>
          <p className="text-(--color-muted) dark:text-(--color-dark-muted) mb-6 text-sm">
            This account's email address isn't confirmed. Sign out and use "Sign in with Google" instead.
          </p>
          <button
            onClick={() => void signOutHere()}
            className="py-2 px-5 text-sm rounded-lg border border-(--color-border) dark:border-(--color-dark-border) text-(--color-muted) dark:text-(--color-dark-muted) hover:text-(--color-ink) dark:hover:text-(--color-dark-ink) transition-colors cursor-pointer"
          >
            Sign out
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="screen bg-(--color-paper) dark:bg-(--color-dark-paper) text-(--color-ink) dark:text-(--color-dark-ink)">
      <header data-public className="sticky top-0 z-40 backdrop-blur-md bg-(--color-paper)/80 dark:bg-(--color-dark-paper)/80 border-b border-(--color-border) dark:border-(--color-dark-border)" style={focus ? { display: "none" } : undefined}>
        <div style={{ maxWidth: "56rem", marginLeft: "auto", marginRight: "auto", paddingLeft: "0.75rem", paddingRight: "0.75rem", height: "2.75rem", display: "flex", alignItems: "center", justifyContent: "space-between" }}>
          <Nav />
          <div style={{ display: "flex", alignItems: "center", gap: "0.75rem" }}>
            {updateBadge}
            {offlineBadge}
            <ShareControl />
            {focusBtn}
            {textSizeBtn}
            {darkBtn}
            <Link
              to="/settings"
              className="text-(--color-muted) dark:text-(--color-dark-muted) hover:text-(--color-ink) dark:hover:text-(--color-dark-ink) transition-colors"
              style={{ fontSize: "0.85rem", display: "flex", alignItems: "center" }}
              title="Settings"
              aria-label="Settings"
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="12" cy="12" r="3" />
                <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
              </svg>
            </Link>
          </div>
        </div>
      </header>

      <Routes>
        <Route path="/" element={<ArticleList />} />
        <Route path="/drudge" element={<DrudgePage />} />
        <Route path="/article/:id" element={<ArticlePage />} />
        <Route path="/settings" element={<SettingsPage user={user} />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </div>
  );
}
