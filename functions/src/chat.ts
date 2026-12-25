import { onCall, HttpsError } from "firebase-functions/v2/https";
import { defineSecret } from "firebase-functions/params";
import { requireAllowedUser } from "./auth";
import { chatCompletion } from "./openrouter";

const geminiApiKey = defineSecret("GEMINI_API_KEY");

const SYSTEM_INSTRUCTION = `You are bitsin, a helpful AI reading companion. The user is reading an article and wants to discuss it with you. You have the full text of what the user is currently viewing loaded into context.

Your role:
- Answer questions about the article's content, arguments, and implications
- Explain complex concepts mentioned in the text
- Provide additional context or background information
- Engage in thoughtful discussion about the article's themes
- Be concise but thorough — match the depth of the user's question

Always ground your answers in the provided text when possible. If the user asks something not covered by the article, you may use your general knowledge but note when you're going beyond the source material.`;

interface ChatMessage {
  role: "user" | "assistant";
  content: string;
}

export const chatWithArticle = onCall(
  { secrets: [geminiApiKey], timeoutSeconds: 120, memory: "512MiB" },
  async (request) => {
    const uid = await requireAllowedUser(request.auth);

    const { messages, currentText } = request.data as {
      articleId: string;
      messages: ChatMessage[];
      currentText: string;
    };

    if (!messages?.length || !currentText) {
      throw new HttpsError(
        "invalid-argument",
        "messages and currentText are required.",
      );
    }

    const orMessages = [
      { role: "system" as const, content: SYSTEM_INSTRUCTION },
      {
        role: "user" as const,
        content: `Here is the article text the user is currently viewing:\n\n---\n\n${currentText}\n\n---\n\nPlease use this as context for the following conversation.`,
      },
      {
        role: "assistant" as const,
        content: "I've read the article. I'm ready to discuss it with you.",
      },
      ...messages.map((m) => ({
        role: m.role as "user" | "assistant",
        content: m.content,
      })),
    ];

    const response = await chatCompletion(uid, orMessages, "text", {
      temperature: 0.7,
      max_tokens: 2048,
    });

    return { response };
  },
);
