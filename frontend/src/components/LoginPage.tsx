import { useState } from "react";
import { GoogleAuthProvider, signInWithPopup, signInWithRedirect } from "firebase/auth";
import { auth } from "../firebase";

export default function LoginPage() {
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const handleLogin = async () => {
    setError(null);
    setLoading(true);
    const provider = new GoogleAuthProvider();
    try {
      await signInWithPopup(auth, provider);
    } catch (err: any) {
      if (err.code === "auth/popup-blocked" || err.code === "auth/popup-closed-by-user") {
        try {
          await signInWithRedirect(auth, provider);
          return;
        } catch (redirectErr: any) {
          console.error("Redirect login failed:", redirectErr);
          setError(redirectErr.message || "Sign-in failed");
          setLoading(false);
          return;
        }
      }
      console.error("Login failed:", err);
      setError(err.message || "Sign-in failed");
      setLoading(false);
    }
  };

  return (
    <div className="min-h-screen flex items-center justify-center bg-(--color-paper) dark:bg-(--color-dark-paper)">
      <div className="text-center max-w-sm px-6">
        <h1 className="font-sans font-bold text-4xl tracking-tight text-(--color-ink) dark:text-(--color-dark-ink) mb-2">
          bitsin
        </h1>
        <p className="text-(--color-muted) dark:text-(--color-dark-muted) mb-8 text-sm">
          your personal reading room
        </p>
        <button
          onClick={handleLogin}
          disabled={loading}
          className="w-full py-3 px-6 bg-(--color-ink) dark:bg-(--color-dark-ink) text-(--color-paper) dark:text-(--color-dark-paper) rounded-lg font-medium text-sm hover:opacity-90 transition-opacity cursor-pointer disabled:opacity-50"
        >
          {loading ? "Signing in..." : "Sign in with Google"}
        </button>
        {error && (
          <p className="mt-3 text-xs text-red-400 text-center">{error}</p>
        )}
      </div>
    </div>
  );
}
