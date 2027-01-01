import { useState } from "react";
import {
  GoogleAuthProvider,
  signInWithPopup,
  signInWithRedirect,
  signInWithEmailAndPassword,
} from "firebase/auth";
import { Link } from "react-router-dom";
import { auth } from "../firebase";

export default function LoginPage() {
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [showEmail, setShowEmail] = useState(false);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");

  const handleLogin = async () => {
    setError(null);
    setLoading(true);
    const provider = new GoogleAuthProvider();
    try {
      await signInWithPopup(auth, provider);
    } catch (err: any) {
      if (err.code === "auth/popup-blocked") {
        try {
          await signInWithRedirect(auth, provider);
          return;
        } catch (redirectErr: any) {
          console.error("Redirect login failed:", redirectErr);
          setError("Google sign-in did not work. Allow this page to open a window, and try again.");
          setLoading(false);
          return;
        }
      }
      console.error("Login failed:", err);
      if (!/popup-closed-by-user|cancelled-popup-request/.test(err.code)) setError("Google sign-in did not work. Try again.");
      setLoading(false);
    }
  };

  const handleEmailLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      await signInWithEmailAndPassword(auth, email.trim(), password);
    } catch (err: any) {
      console.error("Email login failed:", err);
      setError(/network/.test(err.code) ? "The connection was lost. Try again." : "That email and password don't match an account here. New readers sign in with Google.");
      setLoading(false);
    }
  };

  return (
    <main className="screen flex items-center justify-center bg-(--color-paper) dark:bg-(--color-dark-paper)">
      <div data-public className="text-center max-w-sm px-6 py-8 w-full">
        <h1 data-story="site" className="font-sans font-bold text-4xl tracking-tight text-(--color-ink) dark:text-(--color-dark-ink) mb-2">
          bitsin
        </h1>
        <p className="text-(--color-muted) dark:text-(--color-dark-muted) mb-6 text-sm">
          your personal reading room
        </p>
        <ul className="text-sm text-left text-(--color-ink) dark:text-(--color-dark-ink) mb-8 space-y-2 list-disc pl-5">
          <li data-story="add">Add a web page, a PDF or any text, or have a Google Drive folder watched for new PDFs. Your library is yours alone.</li>
          <li data-story="lengths">Read it in full, or shortened to a half, a paragraph or a single sentence.</li>
          <li data-story="listen">Listen to it, and ask questions about it.</li>
        </ul>
        <button
          data-story="sign-in"
          onClick={handleLogin}
          disabled={loading}
          className="w-full py-3 px-6 bg-(--color-ink) dark:bg-(--color-dark-ink) text-(--color-paper) dark:text-(--color-dark-paper) rounded-lg font-medium text-sm hover:opacity-90 transition-opacity cursor-pointer disabled:opacity-50"
        >
          {loading ? "Signing in..." : "Sign in with Google"}
        </button>

        <p data-story="account" className="mt-3 text-xs text-(--color-muted) dark:text-(--color-dark-muted)">
          Free for anyone. Free AI models answer, or an AI account you already have.
        </p>

        <Link
          to="/sample"
          className="mt-2 inline-flex items-center justify-center min-h-10 px-3 text-sm underline text-(--color-ink) dark:text-(--color-dark-ink)"
        >
          Try a sample article first
        </Link>

        {showEmail ? (
          <form onSubmit={handleEmailLogin} className="mt-4 space-y-2 text-left">
            <input
              type="email"
              autoComplete="username"
              placeholder="Email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              className="w-full py-2 px-3 rounded-lg border border-(--color-muted)/30 bg-transparent text-sm text-(--color-ink) dark:text-(--color-dark-ink)"
            />
            <input
              type="password"
              autoComplete="current-password"
              placeholder="Password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="w-full py-2 px-3 rounded-lg border border-(--color-muted)/30 bg-transparent text-sm text-(--color-ink) dark:text-(--color-dark-ink)"
            />
            <button
              type="submit"
              disabled={loading}
              className="w-full py-2 px-6 rounded-lg border border-(--color-ink)/40 dark:border-(--color-dark-ink)/40 text-(--color-ink) dark:text-(--color-dark-ink) font-medium text-sm hover:opacity-90 transition-opacity cursor-pointer disabled:opacity-50"
            >
              {loading ? "Signing in..." : "Sign in with email"}
            </button>
          </form>
        ) : (
          <button
            onClick={() => setShowEmail(true)}
            className="mt-1 block mx-auto min-h-10 px-3 text-xs text-(--color-muted) dark:text-(--color-dark-muted) hover:underline cursor-pointer"
          >
            Use email instead
          </button>
        )}

        {error && (
          <p className="mt-3 text-xs text-red-700 dark:text-red-300 text-center">{error}</p>
        )}
      </div>
    </main>
  );
}
