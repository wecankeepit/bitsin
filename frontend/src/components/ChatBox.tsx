import { useState, useRef, useEffect, useCallback } from "react";
import { marked } from "marked";
import DOMPurify from "dompurify";
import type { ChatMessage } from "../types";

/** An answer may repeat what a stranger's article says, so only plain formatting gets through: no pictures, which would call out to somewhere, no forms, no scripts. */
const safeHtml = (markdown: string) => DOMPurify.sanitize(marked.parse(markdown) as string, {
  ALLOWED_TAGS: ["p", "br", "strong", "em", "b", "i", "del", "code", "pre", "ul", "ol", "li", "blockquote", "h1", "h2", "h3", "h4", "h5", "h6", "hr", "a", "table", "thead", "tbody", "tr", "th", "td", "sup", "sub"],
  ALLOWED_ATTR: ["href", "title", "start"],
});

interface ChatHistoryProps {
  messages: ChatMessage[];
  loading: boolean;
}

export function ChatHistory({ messages, loading }: ChatHistoryProps) {
  const endRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, loading]);

  if (messages.length === 0 && !loading) return null;

  return (
    <div className="space-y-3 mb-4 max-h-96 overflow-y-auto">
      {messages.map((msg, i) => (
        <div
          key={i}
          className={`flex flex-col ${msg.role === "user" ? "items-end" : "items-start"}`}
        >
          <span className="text-xs font-medium uppercase tracking-wider mb-0.5 text-(--color-muted) dark:text-(--color-dark-muted)">
            {msg.role === "user" ? "You" : "bitsin"}
          </span>
          {msg.role === "user" ? (
            <div className="max-w-[85%] px-3 py-2 rounded-lg rounded-br-sm text-sm bg-(--color-surface-dim) dark:bg-(--color-dark-surface) border border-(--color-border) dark:border-(--color-dark-border) whitespace-pre-wrap">
              {msg.content}
            </div>
          ) : (
            <div
              className="max-w-[85%] text-sm chat-markdown"
              dangerouslySetInnerHTML={{
                __html: safeHtml(msg.content),
              }}
            />
          )}
        </div>
      ))}

      {loading && (
        <div className="flex flex-col items-start">
          <span className="text-xs font-medium uppercase tracking-wider mb-0.5 text-(--color-muted) dark:text-(--color-dark-muted)">
            bitsin
          </span>
          <div className="text-sm text-(--color-muted) dark:text-(--color-dark-muted) italic animate-pulse">
            Thinking...
          </div>
        </div>
      )}
      <div ref={endRef} />
    </div>
  );
}

interface ChatInputProps {
  onSend: (message: string) => Promise<void>;
  loading: boolean;
  placeholder?: string;
}

export function ChatInput({ onSend, loading, placeholder }: ChatInputProps) {
  const [input, setInput] = useState("");
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const resize = useCallback(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    ta.style.height = "auto";
    const lineHeight = parseFloat(getComputedStyle(ta).lineHeight) || 20;
    const maxHeight = lineHeight * 3 + 16;
    ta.style.height = `${Math.min(ta.scrollHeight, maxHeight)}px`;
  }, []);

  useEffect(() => {
    resize();
  }, [input, resize]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const val = input.trim();
    if (!val || loading) return;
    setInput("");
    await onSend(val);
    textareaRef.current?.focus();
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      handleSubmit(e);
    }
  };

  return (
    <form onSubmit={handleSubmit} style={{ display: "flex", gap: "0.5rem", alignItems: "flex-end" }}>
      <textarea
        ref={textareaRef}
        value={input}
        onChange={(e) => setInput(e.target.value)}
        onKeyDown={handleKeyDown}
        placeholder={placeholder || "Ask about this article..."}
        disabled={loading}
        rows={1}
        className="flex-1 px-3 py-2 rounded-lg text-sm
          bg-(--color-surface) dark:bg-(--color-dark-surface)
          border border-(--color-border) dark:border-(--color-dark-border)
          text-(--color-ink) dark:text-(--color-dark-ink)
          placeholder:text-(--color-muted) dark:placeholder:text-(--color-dark-muted)
          focus:outline-none focus:ring-2 focus:ring-(--color-accent)/30
          disabled:opacity-50"
        style={{ resize: "none", lineHeight: "1.4", minHeight: "2.25rem" }}
        autoComplete="off"
      />
      <button
        type="submit"
        disabled={!input.trim() || loading}
        className="px-3 py-2 rounded-lg text-sm font-medium
          bg-(--color-ink) dark:bg-(--color-dark-ink)
          text-(--color-paper) dark:text-(--color-dark-paper)
          hover:opacity-80 disabled:opacity-30
          transition-opacity cursor-pointer disabled:cursor-not-allowed"
        style={{ flexShrink: 0, height: "2.25rem" }}
      >
        Send
      </button>
    </form>
  );
}

interface Props {
  messages: ChatMessage[];
  onSend: (message: string) => Promise<void>;
  loading: boolean;
  placeholder?: string;
}

export default function ChatBox({ messages, onSend, loading, placeholder }: Props) {
  return (
    <div className="mt-8 border-t border-(--color-border) dark:border-(--color-dark-border) pt-4">
      <ChatHistory messages={messages} loading={loading} />
      <ChatInput onSend={onSend} loading={loading} placeholder={placeholder} />
    </div>
  );
}
