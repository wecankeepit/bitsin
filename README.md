# bitsin

**Source snapshot** — a point-in-time copy of the working bitsin codebase with
secrets and project-specific identifiers removed.

For an introduction to what bitsin does:
**[wecankeepit.org/bitsin](https://wecankeepit.org/bitsin)**

This is not a maintained open-source project. There is no issue tracker, no PR
workflow, and no guarantee of updates. If you want to run your own instance,
follow the setup guide below.

**Stack:** React, Vite, TypeScript, Tailwind CSS v4, Firebase (Auth, Firestore,
Cloud Functions, Hosting, Storage). AI answers through
[Bloomwinnow](https://github.com/wecankeepit/bloomwinnow), with free models or
subscriptions you already have, or through your own OpenRouter account.

---

## Features

- **A library for everyone** — whoever signs in with Google keeps up to 200 articles, seen by nobody else, and can delete it all at once.
- **Who answers** — free AI, OpenRouter, or a reader's own subscriptions through [onebrowser](https://github.com/wecankeepit/onebrowser). No reader pastes a key.
- **Length control** — summarize to ½, ¼, ⅛, abstract, or TL;DR, or extrapolate before and after.
- **Reading aloud** — the browser's own voice, free and offline, with the sentence it reads highlighted.
- **Prompt box** — ask about bitsin, or change how it looks for you, from the foot of any page.

For the accounts you list as owners, also:

- **Picked voices** — Gemini, Kokoro, ElevenLabs, Qwen and Fish Audio through Bloomwinnow, with the price shown first, or voices you host yourself.
- **Narration queue** — long articles are narrated on the server, and each recording is checked before it is kept.
- **Text made for the ear** — citations, page furniture and figures are handled before anything is read aloud.
- **Offline reading** — installs as an app and keeps chosen articles and their audio on the device.
- **AI chat** — ask questions with the whole article in context.
- **PDFs and web articles** — upload, sync a Google Drive folder, or send in a reader page through a private endpoint.
- **Sharing** — a read-only public link for a single article.
- **Focus mode**, article illustrations, and a front page in the style of the Drudge Report.

## Architecture

```
frontend/                  # React app (installable, works offline)
└── src/
    ├── visitor/           # the pages of everybody who signs in
    ├── components/        # the owners' pages: article list and page, players, settings, voice picker
    ├── wikiware/          # the prompt box, shared with sibling sites
    └── services/          # API calls, device storage, eye-to-ear text mapping
functions-visitor/         # the visitors' library and questions, and the prompt box's server; no provider key
functions/src/             # the owners' Cloud Functions (TypeScript)
├── who.ts                 # who answers: Bloomwinnow, or the OpenRouter account signed in to
├── bloomwinnow.ts, openrouter.ts
├── summarize.ts, chat.ts  # length control and chat
├── narration.ts, narrationQueue.ts, ttsSync.ts   # picked voices and word timings
├── voiceSkins.ts, voiceTrainingCallback.ts
└── cleanr/                # text for the ear; calls hilink's /api/cleanr/assemble
functions-python/          # the owners' Cloud Functions (Python): PDF extraction, Drive sync, direct ingest
tier3/                     # optional: word alignment and self-hosted voices, on Modal
scripts/drive-archive.gs   # optional: files a copy of each ingested PDF in Google Drive
```

The text for the ear comes from [hilink](https://github.com/wecankeepit/hilink)'s
`/api/cleanr/assemble` endpoint, asked with the owner's Bloomwinnow or OpenRouter. To use a
different server, set `CLEANR_BASE_URL` for the functions.

## Setup

You need Node.js 22, Python 3.11 or later, the Firebase CLI and a Firebase project on
the Blaze plan. For the visitors' part alone, one secret is enough.

1. In the Firebase console, enable Authentication (Google sign-in), Firestore,
   Storage, Functions and Hosting, and register a web app.
2. `cp frontend/.env.example frontend/.env` and fill in the web app's values.
3. Replace `your-firebase-project-id` in `.firebaserc`, and `your-project-id` in
   `functions/`, `functions-python/` and `storage.cors.json`.
4. Set the secrets with `firebase functions:secrets:set NAME`:

| Secret | What it is for |
|---|---|
| `OPENROUTER_SEAL` | random words that seal sign-ins: `openssl rand -hex 32` |
| `OWNER_UID` | the Firebase user whose Bloomwinnow answers, and who owns synced and ingested articles |
| `BLOOMWINNOW_KEY` | an API key of your own Bloomwinnow |
| `DRIVE_FOLDER_ID` | the Google Drive folder to sync |
| `BITSIN_INGEST_SECRET` | password for the direct ingest endpoint |
| `BITSIN_ARCHIVE_SECRET`, `DRIVE_ARCHIVE_URL` | the Drive archive script |
| `MODAL_ALIGN_URL`, `MODAL_SHARED_SECRET` | word timings |
| `MODAL_SYNTH_URL`, `MODAL_SYNTH_URL_CHATTERBOX`, `MODAL_SYNTH_URL_F5`, `MODAL_TRAIN_URL`, `VOICE_CALLBACK_SECRET` | self-hosted voices |

   Firebase asks for every secret the code names, so give the parts you don't use a placeholder value.

5. Install and deploy:

```bash
(cd frontend && npm install && npm run build)
(cd functions && npm install && npm run build)
(cd functions-visitor && npm install)
(cd functions-python && python3 -m venv venv && venv/bin/pip install -r requirements.txt)
firebase deploy                             # everything
# or only what visitors need:
firebase deploy --only hosting,firestore,storage,functions:visitor
```

6. For the owners' pages, create an empty document in Firestore at `allowedUsers/<your user id>`.

Owners share one library: any of them can read and change every article in it. Visitors
each have their own. To close the visitors' part without a deploy, write `{ closed: true }`
to the Firestore document `config/visitors`.

Free AI comes from the Bloomwinnow named under `gateway` in `functions-visitor/wikiware.settings.js`,
which answers only sites its owner has approved. Put your own there, or let readers sign in to OpenRouter.

Only copy a voice if the person it belongs to has agreed.

To work on the frontend: `cd frontend && npm run dev`.

---

## License

CC0 1.0 Universal — this work is dedicated to the public domain.
See [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) for details.

Knowledge lives in relationship, not ownership.
