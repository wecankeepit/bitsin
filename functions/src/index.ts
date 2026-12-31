import * as admin from "firebase-admin";
admin.initializeApp();

export { summarize, extrapolate } from "./summarize";
export { chatWithArticle } from "./chat";
export { generateTts, listVoices } from "./tts";
export { generateArticleImage } from "./generateImage";
export { generateTtsSync, deleteTtsSync } from "./ttsSyncCallable";
export { enqueueNarration, narrateArticle } from "./narrationQueue";
export { generateEars } from "./generateEars";
export { labelArticle } from "./label";
export { tidyPage } from "./tidy";
export { getSettings, updateSettings } from "./settings";
export { addVoice, createFinetuneVoice, grantRecordings, listVoiceSkins, deleteVoiceSkin } from "./voiceSkins";
export { voiceTrainingCallback } from "./voiceTrainingCallback";
