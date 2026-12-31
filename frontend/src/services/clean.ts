import DOMPurify from "dompurify";

/**
 * An article's page, safe to draw. It was made from a stranger's document, and with a shared article by somebody else's bitsin, so
 * nothing in it may run, ask for anything or cover the page around it. A style of its own is kept only in the reader's own library.
 */
export const cleanHtml = (html: string, mine: boolean): string => DOMPurify.sanitize(html, {
  FORBID_TAGS: ["style", "form", "input", "button", "textarea", "select", "iframe", "object", "embed", "dialog", "audio", "video"],
  FORBID_ATTR: mine ? ["name"] : ["id", "name", "style", "class"],
});
