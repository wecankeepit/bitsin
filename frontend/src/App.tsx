import { useState, useEffect } from "react";
import { Routes, Route, Navigate, useLocation, Link } from "react-router-dom";
import { onAuthStateChanged, signInWithCustomToken, signOut, getRedirectResult, type User } from "firebase/auth";
import { doc, getDoc } from "firebase/firestore";
import { auth, db } from "./firebase";
import LoginPage from "./components/LoginPage";
import ArticleList from "./components/ArticleList";
import ArticlePage from "./components/ArticlePage";
import DrudgePage from "./components/DrudgePage";

const FRONTPAGES = [
  { path: "/", label: "list" },
  { path: "/drudge", label: "drudge" },
] as const;

function Nav() {
  const { pathname } = useLocation();
  return (
    <nav style={{ display: "flex", alignItems: "baseline", gap: "0.625rem", overflow: "auto", whiteSpace: "nowrap" }}>
      <Link to="/" className="font-sans font-bold" style={{ fontSize: "1rem", letterSpacing: "-0.025em", textDecoration: "none" }}>
        bitsin
      </Link>
      {FRONTPAGES.filter((f) => f.path !== "/").map((fp) => {
        const active = pathname === fp.path;
        return (
          <Link
            key={fp.path}
            to={fp.path}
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
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);
  const [authorized, setAuthorized] = useState<boolean | null>(null);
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
    return onAuthStateChanged(auth, async (u) => {
      setUser(u);
      if (u) {
        const snap = await getDoc(doc(db, "allowedUsers", u.uid));
        setAuthorized(snap.exists());
      } else {
        setAuthorized(null);
      }
      setLoading(false);
    });
  }, []);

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

  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-(--color-paper) dark:bg-(--color-dark-paper)">
        <div className="animate-pulse text-(--color-muted) dark:text-(--color-dark-muted) text-lg font-sans">
          bitsin
        </div>
      </div>
    );
  }

  if (!user) {
    return <LoginPage />;
  }

  if (authorized === null) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-(--color-paper) dark:bg-(--color-dark-paper)">
        <div className="animate-pulse text-(--color-muted) dark:text-(--color-dark-muted) text-lg font-sans">
          bitsin
        </div>
      </div>
    );
  }

  if (!authorized) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-(--color-paper) dark:bg-(--color-dark-paper)">
        <div className="text-center max-w-sm px-6">
          <h1 className="font-sans font-bold text-4xl tracking-tight text-(--color-ink) dark:text-(--color-dark-ink) mb-2">
            bitsin
          </h1>
          <p className="text-(--color-muted) dark:text-(--color-dark-muted) mb-6 text-sm">
            This is a private reading room. Your account is not authorized.
          </p>
          <button
            onClick={() => signOut(auth)}
            className="py-2 px-5 text-sm rounded-lg border border-(--color-border) dark:border-(--color-dark-border) text-(--color-muted) dark:text-(--color-dark-muted) hover:text-(--color-ink) dark:hover:text-(--color-dark-ink) transition-colors cursor-pointer"
          >
            Sign out
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-(--color-paper) dark:bg-(--color-dark-paper) text-(--color-ink) dark:text-(--color-dark-ink)">
      <header className="sticky top-0 z-40 backdrop-blur-md bg-(--color-paper)/80 dark:bg-(--color-dark-paper)/80 border-b border-(--color-border) dark:border-(--color-dark-border)">
        <div style={{ maxWidth: "56rem", marginLeft: "auto", marginRight: "auto", paddingLeft: "0.75rem", paddingRight: "0.75rem", height: "2.75rem", display: "flex", alignItems: "center", justifyContent: "space-between" }}>
          <Nav />
          <div style={{ display: "flex", alignItems: "center", gap: "0.75rem" }}>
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
            <button
              onClick={() => setDark(!dark)}
              className="text-(--color-muted) dark:text-(--color-dark-muted) hover:text-(--color-ink) dark:hover:text-(--color-dark-ink) transition-colors"
              style={{ fontSize: "0.75rem" }}
            >
              {dark ? "Light" : "Dark"}
            </button>
          </div>
        </div>
      </header>

      <Routes>
        <Route path="/" element={<ArticleList />} />
        <Route path="/drudge" element={<DrudgePage />} />
        <Route path="/article/:id" element={<ArticlePage />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </div>
  );
}
