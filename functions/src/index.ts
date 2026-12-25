import * as admin from "firebase-admin";
admin.initializeApp();

export { summarize, extrapolate } from "./summarize";
export { chatWithArticle } from "./chat";
export { generateTts } from "./tts";
export { generateFastTts } from "./fastTts";
export { generateArticleImage } from "./generateImage";
export { ingestPdf } from "./ingestPdf";
export { generateTtsSync, deleteTtsSync } from "./ttsSyncCallable";
export { batchTts } from "./batchTts";
export { enqueueNarration, narrateArticle } from "./narrationQueue";
export { streamTts } from "./streamTts";
export { generateEars } from "./generateEars";
export {
  saveOpenRouterKey,
  removeOpenRouterKey,
  listOpenRouterModels,
  getSettings,
  updateSettings,
  saveProviderKey,
  removeProviderKey,
} from "./settings";
export { createVoiceSkin, createFinetuneVoice, listVoiceSkins, deleteVoiceSkin } from "./voiceSkins";
export { voiceTrainingCallback } from "./voiceTrainingCallback";
