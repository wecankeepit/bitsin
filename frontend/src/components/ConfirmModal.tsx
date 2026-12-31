import { useEffect } from "react";

interface Props {
  title: string;
  body: string;
  confirmLabel?: string;
  cancelLabel?: string;
  destructive?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

export default function ConfirmModal({
  title,
  body,
  confirmLabel = "Confirm",
  cancelLabel = "Cancel",
  destructive,
  onConfirm,
  onCancel,
}: Props) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onCancel();
      if (e.key === "Enter" && !e.repeat) onConfirm();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onCancel, onConfirm]);

  return (
    <div
      role="dialog"
      aria-modal="true"
      onClick={(e) => { if (e.target === e.currentTarget) onCancel(); }}
      style={{
        position: "fixed",
        inset: 0,
        background: "rgba(0,0,0,0.5)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        zIndex: 1000,
        padding: "1rem",
      }}
    >
      <div
        className="bg-(--color-paper) dark:bg-(--color-dark-paper) text-(--color-ink) dark:text-(--color-dark-ink)"
        style={{
          maxWidth: "28rem",
          width: "100%",
          borderRadius: "0.5rem",
          padding: "1.25rem",
          boxShadow: "0 20px 50px rgba(0,0,0,0.4)",
        }}
      >
        <h3 style={{ margin: 0, fontSize: "1rem", fontWeight: 600 }}>{title}</h3>
        <p style={{ marginTop: "0.75rem", marginBottom: "1.25rem", fontSize: "0.875rem", lineHeight: 1.45, whiteSpace: "pre-wrap" }}>
          {body}
        </p>
        <div style={{ display: "flex", gap: "0.5rem", justifyContent: "flex-end" }}>
          <button
            onClick={onCancel}
            className="hover:opacity-80"
            style={{
              padding: "0.4rem 0.9rem",
              fontSize: "0.875rem",
              border: "1px solid currentColor",
              borderRadius: "0.3rem",
              background: "transparent",
              cursor: "pointer",
              opacity: 0.75,
            }}
          >
            {cancelLabel}
          </button>
          <button
            onClick={onConfirm}
            className="hover:opacity-90"
            style={{
              padding: "0.4rem 0.9rem",
              fontSize: "0.875rem",
              border: "none",
              borderRadius: "0.3rem",
              background: destructive ? "#c0392b" : "#2563eb",
              color: "white",
              cursor: "pointer",
              fontWeight: 600,
            }}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
