import { onCall, HttpsError } from "firebase-functions/v2/https";
import { defineSecret } from "firebase-functions/params";
import { GoogleGenAI } from "@google/genai";
import { requireAllowedUser } from "./auth";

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
    await requireAllowedUser(request.auth);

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

    const ai = new GoogleGenAI({ apiKey: geminiApiKey.value() });

    const contents = [
      {
        role: "user" as const,
        parts: [
          {
            text: `Here is the article text the user is currently viewing:\n\n---\n\n${currentText}\n\n---\n\nPlease use this as context for the following conversation.`,
          },
        ],
      },
      {
        role: "model" as const,
        parts: [
          {
            text: "I've read the article. I'm ready to discuss it with you.",
          },
        ],
      },
      ...messages.map((m) => ({
        role: (m.role === "assistant" ? "model" : "user") as "model" | "user",
        parts: [{ text: m.content }],
      })),
    ];

    const response = await ai.models.generateContent({
      model: "gemini-3-flash-preview",
      contents,
      config: {
        systemInstruction: SYSTEM_INSTRUCTION,
        temperature: 0.7,
        maxOutputTokens: 2048,
      },
    });

    return { response: response.text || "" };
  },
);
