import * as admin from "firebase-admin";
admin.initializeApp();

export { summarize, extrapolate } from "./summarize";
export { chatWithArticle } from "./chat";
export { generateTts } from "./tts";
export { generateFastTts, generatePreviewTts } from "./fastTts";
export { generateArticleImage } from "./generateImage";
export { ingestPdf } from "./ingestPdf";
