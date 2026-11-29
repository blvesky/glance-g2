# Glance — 30-Second Brief & Inbox Zero for Even G2

**Track 04 · AI Assistants & Work** (+ Best Telegram integration)

Your next meeting briefed in 30 seconds. Your inbox cleared in 30 seconds.
No phone, no typing — one glance, one tap, or one spoken sentence.

Glance is an Even G2 web app (Even Hub SDK) backed by a small Node server:

- **30-second meeting brief** — next meeting, who's coming, the three things
  that changed, and the one decision you need to make. One screen.
- **30-second inbox zero** — a unified, priority-sorted inbox across
  **Telegram** and **Gmail**. Every message arrives with an **AI-drafted
  reply**. Approve it with one tap, replace it by **voice**, or skip it with
  a swipe. A live clock on screen proves the 30 seconds.
- **Telegram, for real** — a Telegram bot (Bot API) feeds the glasses inbox
  and delivers your replies. Pair once with a 6-digit code; from then on,
  messages from your paired chats appear on G2 and your one-tap or voice
  replies go straight back into the chat.

## Demo

**Video (2:21, recorded in the official Even Hub simulator):**
[`demo/glance-demo.mp4`](demo/glance-demo.mp4) — the full flow: meeting
brief → inbox → AI draft → confirm → voice reply → skip → inbox zero
(5 replied, 1 skipped, every send confirmed on the glasses first).

| Home | Meeting brief | Message + AI draft |
| --- | --- | --- |
| ![home](docs/screen-home.png) | ![brief](docs/screen-brief.png) | ![detail](docs/screen-detail.png) |

| Voice reply → confirm | Inbox zero |
| --- | --- |
| ![voice confirm](docs/screen-voice-confirm.png) | ![zero](docs/screen-zero.png) |

A packaged build is included: [`glance.ehpk`](glance.ehpk)
(`evenhub pack app.json dist`).

## Why it fits G2

G2 shows one thing at a time on a 576×288 monochrome display. Glance is
built around exactly that: **one screen = one decision**, large text,
a maximum of ~10 short lines, and every action mapped to a single gesture.

| Gesture | Action |
| --- | --- |
| Tap (temple / R1 ring) | Primary action: open, approve draft, send |
| Double tap | Next message / skip (root page: system exit dialog) |
| Long press | Voice reply (glasses mic) |
| Swipe up / down | Previous / next (scroll events, on hardware) |

## How it works

```
Telegram chats ──Bot API──┐
Gmail (read-only) ────────┼──> Glance backend ──> G2 app (Even Hub SDK)
Google Calendar ──────────┘    · priority inbox        · one-screen state machine
                               · AI reply drafts       · tap / swipe / voice input
                               · STT endpoint          · one-tap confirm before send
                               · pairing codes
Phone companion (Web Speech) ──> dictated replies appear on the glasses
```

- **Glasses app** (`src/main.ts`): a single-text-container state machine on
  `@evenrealities/even_hub_sdk` — home → brief → inbox → detail → voice →
  confirm → inbox-zero. Flicker-free `textContainerUpgrade` updates; the
  root page exits with the required system dialog (`shutDownPageContainer(1)`).
- **Backend** (`server/server.mjs`, zero dependencies): all API keys live
  here, never in the app. External calls are whitelisted in `app.json`.
- **Voice**: long-press captures the G2 four-mic array via `audioControl`;
  audio goes to the backend, which forwards it to any Whisper-compatible
  STT endpoint. No STT configured? The **phone companion page** (`/companion`)
  uses the Web Speech API to dictate the reply, which then appears on the
  glasses for one-tap sending — the glasses never need a keyboard.
- **AI drafts**: with `GEMINI_API_KEY` set, drafts are written by an LLM
  (≤22 words, glasses-length). Without it, built-in intent templates
  (approve / confirm / running-late / review-later) keep the flow working.

## Run it

```bash
# 1. Backend (demo data works with zero config)
node server/server.mjs            # http://localhost:8787

# 2. Glasses app
npm install
npm run dev                       # http://localhost:5173

# 3. Even Hub simulator
npm install -g @evenrealities/evenhub-simulator
evenhub-simulator http://localhost:5173
```

Then: tap for the brief, tap again for the inbox, approve drafts with a
tap, hold to answer by voice (open `http://localhost:8787/companion` on
your phone to dictate), and watch the clock beat 0:30.

### Go live (2 minutes each)

- **Telegram**: create a bot via @BotFather → set `TELEGRAM_BOT_TOKEN` →
  `POST /api/pair` for a code → send `/pair <code>` to your bot. Done:
  paired chats stream to G2 and replies are delivered by the bot.
- **Gmail + Calendar**: set `GOOGLE_ACCESS_TOKEN` (read-only scopes) —
  the inbox and the next-meeting brief switch to your real data.
- **LLM drafts**: set `GEMINI_API_KEY`.
- **Speech-to-text**: set `STT_API_URL` to any Whisper-compatible endpoint.

### On real hardware (read this before sideloading)

The simulator runs everything on one machine, so `localhost` works there.
On physical G2 glasses the WebView lives on your phone — `localhost` is
the phone, not your backend machine. To run Glance on hardware:

1. Run the backend on a reachable address (LAN IP or a tunnel such as ngrok).
2. Build the app with that address: `VITE_API_BASE=http://<backend-host>:8787 npm run build`.
3. In `app.json`, set the `network` permission whitelist to the same origin,
   then re-pack: `evenhub pack app.json dist`.

## Safety & privacy

- **Confirm before every send**: nothing leaves the app without the
  on-glasses confirm screen showing the exact recipient, channel and text.
- **Scoped delivery**: Telegram replies are delivered only to chats you
  explicitly linked with a one-time 6-digit `/pair` code (single-use,
  expires after 10 minutes, verified on the backend). Google access is
  read-only (`gmail.readonly`, `calendar.readonly`); Gmail replies are
  recorded in the backend audit log (`GET /api/outbox`) instead of being
  auto-sent from the glasses.
- **Zero secrets in the app bundle**: all tokens (`TELEGRAM_BOT_TOKEN`,
  `GOOGLE_ACCESS_TOKEN`, `GEMINI_API_KEY`, `STT_API_KEY`) live only in the
  backend. `app.json` whitelists only the backend origin.
- **Demo fallback**: if the backend is unreachable, the app falls back to
  the fictional bundled dataset so the full gesture flow can still be
  evaluated offline.

## What existed before Nov 23

Nothing project-specific. Glance was written during the hackathon on top
of the public Even Hub SDK (`@evenrealities/even_hub_sdk`), Vite and
TypeScript. The demo dataset is fictional.

## Feature requests for the platform teams (max 5)

1. Simulator: a scriptable automation API for swipe / long-press events
   (CI-friendly demo recording).
2. SDK: a first-class "confirm dialog" container for send-money/send-message
   actions, so every app doesn't rebuild the pattern.
3. Even Hub: push a "new message" badge to a sleeping app without opening it.
4. Telegram Mini Apps: a glasses-sized (576×288 mono) rendering profile.
5. SDK: streaming partial STT results as an event type, so voice replies
   can render word-by-word on the display.
