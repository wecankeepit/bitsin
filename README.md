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

- **A library for everyone** — whoever signs in with Google has the same bitsin with a library of their own, seen by nobody else. Up to 1,000 articles, and it can all be deleted at once.
- **PDFs and web articles** — add a link, a text or a PDF, have a Google Drive folder watched, save the page you are reading with a bookmark, or send in pages from [onebrowser](https://github.com/wecankeepit/onebrowser) with a key of your own.
- **Who answers** — free AI, a reader's own OpenRouter account, or their own subscriptions through onebrowser or a Bloomwinnow of theirs.
- **Length control** — summarize to ½, ¼, ⅛, abstract, or TL;DR, or extrapolate before and after.
- **Reading aloud** — the browser's own voice, free and offline. With an account of your own also picked voices, with the price shown first, or voices you train and host yourself (`tier3/SETUP.md`).
- **Narration queue** — long articles are narrated on the server, and each recording is checked before it is kept.
- **Text made for the ear** — citations, page furniture and figures are handled before anything is read aloud.
- **Offline reading** — installs as an app and keeps chosen articles and their audio on the device.
- **AI chat** — ask questions with the whole article in context.
- **Sharing** — a read-only public link for a single article.
- **Focus mode**, article illustrations, and a front page in the style of the Drudge Report.
- **Prompt box** — ask about bitsin, or change how it looks for you, from the foot of any page.

## Architecture

```
frontend/                  # React app (installable, works offline)
└── src/
    ├── components/        # article list and page, players, settings, voice picker
    ├── wikiware/          # the prompt box, shared with sibling sites
    └── services/          # API calls, device storage, eye-to-ear text mapping
functions-visitor/         # free AI, adding and deleting articles, and the prompt box's server; no provider key
functions/src/             # Cloud Functions (TypeScript)
├── who.ts                 # who answers: Bloomwinnow, or the OpenRouter account signed in to
├── bloomwinnow.ts, openrouter.ts
├── summarize.ts, chat.ts  # length control and chat
├── narration.ts, narrationQueue.ts, ttsSync.ts   # picked voices and word timings
├── voiceSkins.ts, voiceTrainingCallback.ts, selfHosted.ts   # trained voices, on the site's server or a reader's own
├── ownKey.ts, meter.ts    # what a reader brought, sealed; how much computing others may use
└── cleanr/                # text for the ear; calls hilink's /api/cleanr/assemble
functions-python/          # Cloud Functions (Python): PDF extraction, watched Drive folders, direct ingest
├── people.py              # who may use it, what other people's work may cost, whose folder is whose
tier3/                     # optional: word alignment and self-hosted voices, on Modal
scripts/drive-archive.gs   # optional: files a copy of each ingested PDF in Google Drive
```

The text for the ear comes from [hilink](https://github.com/wecankeepit/hilink)'s
`/api/cleanr/assemble` endpoint, asked with the reader's Bloomwinnow or OpenRouter. To use a
different server, set `CLEANR_BASE_URL` for the functions.

## Setup

You need Node.js 22, Python 3.11 or later, the Firebase CLI and a Firebase project on
the Blaze plan.

1. In the Firebase console, enable Authentication (Google sign-in), Firestore,
   Storage, Functions and Hosting, and register a web app.
2. `cp frontend/.env.example frontend/.env` and fill in the web app's values.
3. Replace `your-firebase-project-id` in `.firebaserc`, and `your-project-id` in
   `functions/`, `functions-python/` and `storage.cors.json`.
4. Set the secrets with `firebase functions:secrets:set NAME`:

| Secret | What it is for |
|---|---|
| `OPENROUTER_SEAL` | random words that seal sign-ins: `openssl rand -hex 32` |
| `OWNER_UID` | the Firebase user the next four belong to |
| `BLOOMWINNOW_KEY` | an API key of the owner's Bloomwinnow |
| `DRIVE_FOLDER_ID` | the owner's Google Drive folder to watch |
| `BITSIN_INGEST_SECRET` | password for the direct ingest endpoint |
| `BITSIN_ARCHIVE_SECRET`, `DRIVE_ARCHIVE_URL` | the Drive archive script |
| `MODAL_ALIGN_URL`, `MODAL_SHARED_SECRET` | word timings |
| `MODAL_SYNTH_URL`, `MODAL_SYNTH_URL_CHATTERBOX`, `MODAL_SYNTH_URL_F5`, `MODAL_TRAIN_URL`, `VOICE_CALLBACK_SECRET` | self-hosted voices |

   Firebase asks for every secret the code names, so give the parts you don't use a placeholder value.
   Everybody else brings their own in Settings.

5. Install and deploy:

```bash
(cd frontend && npm install && npm run build)
(cd functions && npm install && npm run build)
(cd functions-visitor && npm install)
(cd functions-python && python3 -m venv venv && venv/bin/pip install -r requirements.txt)
firebase deploy
```

6. Create an empty document in Firestore at `allowedUsers/<your user id>`. It lifts the limits that keep other
   people's use from running up your bill (`functions/src/meter.ts`).

To stop other people's new articles without a deploy, write `{ closed: true }` to the Firestore document
`config/visitors`. They can still read and delete theirs.

Free AI comes from the Bloomwinnow named under `gateway` in `functions-visitor/wikiware.settings.js`,
which answers only sites its owner has approved. Put your own there, or let readers sign in to OpenRouter.

Only copy a voice if the person it belongs to has agreed.

To work on the frontend: `cd frontend && npm run dev`.

---

## License

CC0 1.0 Universal — this work is dedicated to the public domain.
See [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) for details.

Knowledge lives in relationship, not ownership.
