# bitsin

**Source snapshot** — a point-in-time copy of the working bitsin codebase
with secrets and project-specific identifiers removed.

For an introduction to what bitsin does:
**[wecankeepit.org/bitsin](https://wecankeepit.org/bitsin)**

This is not a maintained open-source project. There is no issue tracker, no PR
workflow, and no guarantee of updates. If you want to run your own instance,
follow the setup guide below.

**Stack:** React + Vite + TypeScript + Tailwind CSS v4, Firebase (Auth,
Firestore, Cloud Functions, Hosting, Storage), Google Gemini, Google Cloud TTS.

---

## Architecture

```
frontend/                    # React SPA (Vite + TypeScript)
├── src/
│   ├── components/          # ArticleList, ArticlePage, DrudgePage, AudioPlayer,
│   │                        # ChatBox, LengthControl, SyncedHtml, SyncedText
│   ├── services/            # API calls and Firestore reads
│   ├── firebase.ts          # Firebase initialization (reads from env vars)
│   └── types.ts             # TypeScript types
functions/                   # Firebase Cloud Functions (TypeScript, 2nd gen)
└── src/
    ├── summarize.ts         # Gemini-powered length control (½, ¼, ⅛, abstract, TL;DR)
    ├── chat.ts              # Gemini chat with article context
    ├── tts.ts               # Gemini TTS (high quality, chunked WAV)
    ├── fastTts.ts           # Google Cloud TTS (fast MP3 preview + full)
    ├── generateImage.ts     # Gemini Imagen editorial illustrations
    └── ingestPdf.ts         # PDF text extraction + metadata via Gemini
functions-python/            # Firebase Cloud Functions (Python)
└── main.py                  # Google Drive sync, PDF ingestion pipelines
                             # (simple + deep/academic), image triage
firebase.json                # Firebase configuration
firestore.rules              # Firestore security rules
storage.rules                # Storage security rules
```

---

## Features

- **Length control** — Summarize to ½, ¼, ⅛, abstract, or TL;DR. Extrapolate before/after.
- **Text-to-speech** — Gemini TTS + Google Cloud TTS with play/pause, skip, speed control, and resume.
- **AI chat** — Ask questions about whatever you're reading, with full text in context.
- **AI-generated article images** — Each article gets a unique editorial illustration via Gemini Imagen.
- **PDF ingestion** — Upload PDFs or auto-sync from a Google Drive folder.
- **Drudge Report view** — A Drudge-style front page ranked by freshness and reading affinity.

---

## Prerequisites

- **Node.js** ≥ 22
- **Python** ≥ 3.11 (for Python Cloud Functions)
- **Firebase CLI**: `npm install -g firebase-tools`
- A **Firebase project** (Blaze plan required for Cloud Functions)
- A **Gemini API key** (for summarization, chat, TTS, image generation, PDF processing)

---

## Setup Guide

### 1. Create a Firebase Project

1. Go to [Firebase Console](https://console.firebase.google.com/)
2. Create a new project
3. Enable these services:
   - **Authentication** (Google sign-in provider)
   - **Cloud Firestore**
   - **Cloud Storage**
   - **Cloud Functions** (requires Blaze billing plan)
   - **Hosting**
4. Register a **Web app** in Project Settings and copy the config values

### 2. Configure Environment

```bash
cp frontend/.env.example frontend/.env
# Fill in the Firebase config values from step 1
```

### 3. Set Secrets

```bash
# Gemini API key (used by all Cloud Functions)
firebase functions:secrets:set GEMINI_API_KEY

# Google Drive folder ID (for auto-sync — optional)
firebase functions:secrets:set DRIVE_FOLDER_ID
```

### 4. Update Project References

Search for `your-firebase-project-id` and `your-project-id` in the codebase
and replace with your actual Firebase project ID. Key locations:
- `.firebaserc`
- `functions-python/main.py` (service account email)

### 5. Install Dependencies

```bash
# Frontend
cd frontend && npm install && cd ..

# TypeScript Cloud Functions
cd functions && npm install && cd ..

# Python Cloud Functions
cd functions-python
python3 -m venv venv
source venv/bin/activate
pip install -r requirements.txt
cd ..
```

### 6. Deploy

```bash
# Build TypeScript functions
cd functions && npm run build && cd ..

# Deploy everything
firebase deploy
```

### 7. Run Frontend Locally

```bash
cd frontend && npm run dev
```

Visit `http://localhost:3000`. The frontend talks directly to the remote Firebase project.

---

## License

CC0 1.0 Universal — this work is dedicated to the public domain.
See [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) for details.

## Legal / Copyright

Knowledge lives in relationship, not ownership.

---

*This snapshot was generated on 2026-03-26.*
