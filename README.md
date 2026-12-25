# bitsin

**Source snapshot** — a point-in-time copy of the working bitsin codebase with
secrets and project-specific identifiers removed.

For an introduction to what bitsin does:
**[wecankeepit.org/bitsin](https://wecankeepit.org/bitsin)**

This is not a maintained open-source project. There is no issue tracker, no PR
workflow, and no guarantee of updates. If you want to run your own instance,
follow the setup guide below.

**Stack:** React, Vite, TypeScript, Tailwind CSS v4, Firebase (Auth, Firestore,
Cloud Functions, Hosting, Storage), OpenRouter, Google Gemini, Google Cloud TTS,
and optional self-hosted voices on Modal.

---

## Features

- **Length control** — summarize to ½, ¼, ⅛, abstract, or TL;DR, or extrapolate before and after.
- **Listening** — play, pause, skip, change speed and resume, with each word highlighted as it is spoken.
- **Narration queue** — long articles are narrated on the server, and each recording is checked before it is kept.
- **Choice of voices** — Gemini, Google Cloud, Fish Audio, DeepInfra and fal, or voices you host yourself.
- **Text made for the ear** — citations, page furniture and figures are handled before anything is read aloud.
- **Offline reading** — installs as an app and keeps chosen articles and their audio on the device.
- **AI chat** — ask questions with the whole article in context.
- **Your own keys and models** — connect OpenRouter and pick the models in Settings.
- **PDFs and web articles** — upload, sync a Google Drive folder, or send in a reader page through a private endpoint.
- **Sharing** — a read-only public link for a single article.
- **Focus mode**, article illustrations, and a front page in the style of the Drudge Report.

## Architecture

```
frontend/                  # React app (installable, works offline)
└── src/
    ├── components/        # article list and page, audio player, settings, voice picker
    ├── hooks/             # focus mode, online state, tap actions
    └── services/          # API calls, device storage, eye-to-ear text mapping
functions/src/             # Cloud Functions (TypeScript)
├── summarize.ts, chat.ts  # length control and chat
├── openrouter.ts          # model calls and per-user settings
├── tts.ts, fastTts.ts, streamTts.ts, batchTts.ts, narrationQueue.ts
├── ttsSync.ts             # word timings
├── voiceSkins.ts, voiceCloning.ts, voiceTrainingCallback.ts
└── cleanr/                # text for the ear; calls hilink's /api/cleanr/assemble
functions-python/          # Cloud Functions (Python): PDF extraction, Drive sync, direct ingest
tier3/                     # optional: word alignment and self-hosted voices, on Modal
scripts/drive-archive.gs   # optional: files a copy of each ingested PDF in Google Drive
```

The text for the ear comes from [hilink](https://github.com/wecankeepit/hilink)'s
`/api/cleanr/assemble` endpoint, called with your own OpenRouter key. To use a
different server, set `CLEANR_BASE_URL` for the functions.

## Setup

You need Node.js 22, Python 3.11 or later, the Firebase CLI, a Firebase project on
the Blaze plan, and a Gemini API key.

1. In the Firebase console, enable Authentication (Google sign-in), Firestore,
   Storage, Functions and Hosting, and register a web app.
2. `cp frontend/.env.example frontend/.env` and fill in the web app's values.
3. Replace `your-firebase-project-id` in `.firebaserc`, and `your-project-id` in
   `functions/`, `functions-python/` and `storage.cors.json`.
4. Set the secrets with `firebase functions:secrets:set NAME`:

| Secret | What it is for |
|---|---|
| `GEMINI_API_KEY` | default models |
| `OWNER_UID` | the Firebase user who owns synced and ingested articles |
| `DRIVE_FOLDER_ID` | the Google Drive folder to sync |
| `BITSIN_INGEST_SECRET` | password for the direct ingest endpoint |
| `BITSIN_ARCHIVE_SECRET`, `DRIVE_ARCHIVE_URL` | the Drive archive script |
| `DEEPINFRA_API_KEY` | DeepInfra voices |
| `MODAL_ALIGN_URL`, `MODAL_SHARED_SECRET` | word timings |
| `MODAL_SYNTH_URL`, `MODAL_SYNTH_URL_CHATTERBOX`, `MODAL_SYNTH_URL_F5`, `MODAL_TRAIN_URL`, `VOICE_CALLBACK_SECRET` | self-hosted voices |

   Firebase asks for every secret the code names, so give the parts you don't use a placeholder value.

5. Install and deploy:

```bash
(cd frontend && npm install && npm run build)
(cd functions && npm install && npm run build)
(cd functions-python && python3 -m venv venv && venv/bin/pip install -r requirements.txt)
firebase deploy
```

6. In Firestore, create an empty document at `allowedUsers/<your user id>`.

Everyone on that list shares one library: any of them can read and change every
article. Keep it to yourself, or tighten `firestore.rules` and `storage.rules` first.

Only copy a voice if the person it belongs to has agreed.

To work on the frontend: `cd frontend && npm run dev`.

---

## License

CC0 1.0 Universal — this work is dedicated to the public domain.
See [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) for details.

Knowledge lives in relationship, not ownership.
