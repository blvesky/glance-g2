// Glance backend — zero-dependency Node server.
//
// Serves the data + action APIs the G2 glasses app calls:
//   GET  /api/brief            next meeting + 30-second brief
//   GET  /api/inbox            unified inbox (Telegram + Gmail, priority sorted)
//   POST /api/draft            AI reply draft (Gemini LLM if key set, else smart templates)
//   POST /api/send             send a reply (Telegram Bot API when configured)
//   POST /api/stt              speech-to-text (forwards to STT_API_URL if configured)
//   GET  /companion            phone companion page (dictate / type a reply for the glasses)
//   POST /api/companion        companion pushes a transcript
//   GET  /api/companion/latest glasses poll for the newest transcript
//   POST /api/pair             create a pairing code (link a Telegram chat: /pair <code>)
//
// All secrets live ONLY here (env vars), never in the glasses app.
// With no env vars set, the server runs on realistic demo data so the whole
// flow works end to end in the Even Hub simulator.

import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const PORT = process.env.PORT ?? 8787
const TG_TOKEN = process.env.TELEGRAM_BOT_TOKEN ?? ''
const GOOGLE_TOKEN = process.env.GOOGLE_ACCESS_TOKEN ?? ''
const GEMINI_KEY = process.env.GEMINI_API_KEY ?? ''
const STT_API_URL = process.env.STT_API_URL ?? '' // e.g. an OpenAI-compatible /audio/transcriptions endpoint
const STT_API_KEY = process.env.STT_API_KEY ?? ''

// ---------------------------------------------------------------- demo data
const DEMO_MEETING = {
  title: 'Q3 Roadmap Review',
  startsInMin: 25,
  durationMin: 30,
  attendees: ['Sarah (PM)', 'Kenji (Eng)', 'Maria (Design)'],
  location: 'Meet / Room B',
  briefPoints: [
    'Sarah moved launch to Nov 12',
    'Kenji: API freeze needs your OK',
    'Budget: +8% infra, needs sign-off',
  ],
  prepAsk: 'Decide: approve API freeze?',
}

const DEMO_INBOX = [
  { id: 'tg-1', source: 'telegram', from: 'Sarah Kim', chat: 'Product Core', body: 'Running 10 min late to the roadmap review — can we start with the launch date item without me?', summary: 'Sarah: 10 min late, start w/o her?', priority: 'now', minutesAgo: 2, draft: 'No problem — we will start with the launch date and loop you in when you join.' },
  { id: 'gm-1', source: 'gmail', from: 'Kenji Watanabe', subject: 'API freeze sign-off needed today', body: "To freeze the v2 API for the Nov 12 launch I need your explicit sign-off today. One line reply is enough.", summary: 'Kenji: API freeze sign-off today', priority: 'now', minutesAgo: 14, draft: 'Approved — freeze the v2 API as specced. Thanks for flagging early.' },
  { id: 'tg-2', source: 'telegram', from: 'Dubai Founders', chat: 'Channel digest', body: 'Digest: 3 new posts — G2 dev grants open, TON payouts guide updated, Daos Hub demo day photos.', summary: 'Digest: grants, TON guide, photos', priority: 'fyi', minutesAgo: 31, draft: 'Saved for later.' },
  { id: 'gm-2', source: 'gmail', from: 'Maria Lopez', subject: 'New onboarding mockups ready', body: 'Mockups for the new onboarding flow are in Drive. No rush — feedback by Friday would be great.', summary: 'Maria: mockups ready, due Fri', priority: 'today', minutesAgo: 47, draft: 'Thanks Maria — I will review tonight and send notes before Friday.' },
  { id: 'gm-3', source: 'gmail', from: 'Finance Ops', subject: 'Infra invoice +8% — confirm?', body: "This month's infra invoice is 8% over plan (GPU burst). Reply CONFIRM to approve or flag for review.", summary: 'Finance: invoice +8%, confirm?', priority: 'today', minutesAgo: 63, draft: 'CONFIRM — approved. The burst was the launch load test.' },
  { id: 'tg-3', source: 'telegram', from: 'Alex Rivera', chat: 'Direct', body: 'Sent you the user interview notes. The glanceable inbox idea got the strongest reaction, btw.', summary: 'Alex: interview notes sent', priority: 'fyi', minutesAgo: 95, draft: 'Got them — reading tonight, thanks!' },
]

// ---------------------------------------------------------------- state
const state = {
  tgItems: [], // live Telegram items from the bot
  tgChatByItem: new Map(), // itemId -> chatId (for replies)
  tgOffset: 0,
  pairedChats: new Set(),
  pairCodes: new Map(), // code -> createdAt
  companion: { text: '', at: 0 },
  outbox: [], // sent replies (audit log)
}

// ---------------------------------------------------------------- telegram
async function tgApi(method, params) {
  const res = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(params),
  })
  const json = await res.json().catch(() => null)
  return json?.ok ? json.result : null
}

async function pollTelegram() {
  if (!TG_TOKEN) return
  try {
    const updates = await tgApi('getUpdates', { offset: state.tgOffset, timeout: 0 })
    for (const u of updates ?? []) {
      state.tgOffset = u.update_id + 1
      const msg = u.message
      if (!msg?.text) continue
      const chatId = msg.chat.id
      if (msg.text.startsWith('/pair')) {
        const code = msg.text.split(/\s+/)[1]
        const createdAt = code ? state.pairCodes.get(code) : undefined
        // Pairing codes are single-use and expire after 10 minutes.
        if (createdAt && Date.now() - createdAt < 10 * 60 * 1000) {
          state.pairCodes.delete(code)
          state.pairedChats.add(chatId)
          await tgApi('sendMessage', { chat_id: chatId, text: 'Paired with Glance on your G2. New messages will appear in your glanceable inbox.' })
        }
        continue
      }
      if (!state.pairedChats.has(chatId)) continue
      const item = {
        id: `tg-live-${msg.message_id}-${chatId}`,
        source: 'telegram',
        from: [msg.from?.first_name, msg.from?.last_name].filter(Boolean).join(' ') || 'Telegram',
        chat: msg.chat.title ?? 'Direct',
        body: msg.text,
        summary: msg.text.slice(0, 44),
        priority: 'now',
        minutesAgo: 0,
        draft: '',
      }
      state.tgItems.unshift(item)
      state.tgChatByItem.set(item.id, chatId)
    }
    state.tgItems = state.tgItems.slice(0, 20)
  } catch {
    /* keep polling */
  }
}
if (TG_TOKEN) setInterval(pollTelegram, 3000)

// ---------------------------------------------------------------- gmail / calendar (read-only, env token)
async function googleGet(path) {
  const res = await fetch(`https://www.googleapis.com${path}`, {
    headers: { authorization: `Bearer ${GOOGLE_TOKEN}` },
  })
  if (!res.ok) return null
  return res.json()
}

const PRIORITY_RANK = { now: 0, today: 1, fyi: 2 }

async function liveInbox() {
  const items = [...state.tgItems]
  if (GOOGLE_TOKEN) {
    const list = await googleGet('/gmail/v1/users/me/messages?maxResults=6&q=is:unread')
    for (const m of list?.messages ?? []) {
      const full = await googleGet(`/gmail/v1/users/me/messages/${m.id}?format=metadata&metadataHeaders=From&metadataHeaders=Subject`)
      const header = (name) => full?.payload?.headers?.find((h) => h.name === name)?.value ?? ''
      items.push({
        id: `gm-live-${m.id}`,
        source: 'gmail',
        from: header('From'),
        subject: header('Subject'),
        body: full?.snippet ?? '',
        summary: (header('Subject') || full?.snippet || '').slice(0, 44),
        priority: 'today',
        minutesAgo: 0,
        draft: '',
      })
    }
  }
  const merged = items.length ? items : DEMO_INBOX
  // Priority first (now > today > fyi), then most recent first.
  return [...merged].sort(
    (a, b) => (PRIORITY_RANK[a.priority] ?? 3) - (PRIORITY_RANK[b.priority] ?? 3) || a.minutesAgo - b.minutesAgo,
  )
}

async function liveBrief(inbox) {
  if (GOOGLE_TOKEN) {
    const now = new Date().toISOString()
    const cal = await googleGet(`/calendar/v3/calendars/primary/events?timeMin=${encodeURIComponent(now)}&maxResults=1&singleEvents=true&orderBy=startTime`)
    const ev = cal?.items?.[0]
    if (ev) {
      const start = new Date(ev.start.dateTime ?? ev.start.date)
      return {
        meeting: {
          title: ev.summary ?? 'Next meeting',
          startsInMin: Math.max(0, Math.round((start.getTime() - Date.now()) / 60000)),
          durationMin: 30,
          attendees: (ev.attendees ?? []).slice(0, 4).map((a) => a.displayName ?? a.email),
          location: ev.location ?? '—',
          briefPoints: [ev.description?.slice(0, 120) ?? 'No agenda attached'],
          prepAsk: 'Open the meeting to see the full agenda',
        },
        unreadTelegram: inbox.filter((i) => i.source === 'telegram').length,
        unreadMail: inbox.filter((i) => i.source === 'gmail').length,
      }
    }
  }
  return {
    meeting: DEMO_MEETING,
    unreadTelegram: inbox.filter((i) => i.source === 'telegram').length,
    unreadMail: inbox.filter((i) => i.source === 'gmail').length,
  }
}

// ---------------------------------------------------------------- AI draft
function templateDraft(item) {
  const body = (item.body ?? '').toLowerCase()
  if (/sign-off|sign off|approve|approval/.test(body)) return 'Approved — go ahead as specced. Thanks for flagging it early.'
  if (/confirm/.test(body)) return 'CONFIRM — approved, thanks.'
  if (/late|delay/.test(body)) return 'No problem — we will start without you and loop you in when you join.'
  if (/friday|by eod|review/.test(body)) return `Thanks ${item.from.split(' ')[0]} — I will review tonight and reply in the thread.`
  if (item.priority === 'fyi') return 'Got it — thanks for sharing.'
  return `Thanks ${item.from.split(' ')[0]} — noted, I will follow up today.`
}

async function aiDraft(item) {
  if (!GEMINI_KEY) return templateDraft(item)
  try {
    const prompt = `You write reply drafts for a busy founder reading on smart glasses. Reply to this ${item.source} message from ${item.from} in at most 22 words. Direct, warm, no placeholders, no signature. Message: "${item.body}"`
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-flash-latest:generateContent?key=${GEMINI_KEY}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] }),
    })
    const json = await res.json()
    const text = json?.candidates?.[0]?.content?.parts?.[0]?.text?.trim()
    return text || templateDraft(item)
  } catch {
    return templateDraft(item)
  }
}

// ---------------------------------------------------------------- http
function send(res, code, obj, type = 'application/json') {
  const body = typeof obj === 'string' ? obj : JSON.stringify(obj)
  res.writeHead(code, {
    'content-type': type,
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'content-type, authorization',
    'access-control-allow-methods': 'GET, POST, OPTIONS',
  })
  res.end(body)
}

async function readJson(req) {
  const chunks = []
  for await (const c of req) chunks.push(c)
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { return {} }
}

const here = dirname(fileURLToPath(import.meta.url))

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`)
  try {
    if (req.method === 'OPTIONS') return send(res, 204, '')
    if (url.pathname === '/api/brief' && req.method === 'GET') {
      const inbox = await liveInbox()
      return send(res, 200, await liveBrief(inbox))
    }
    if (url.pathname === '/api/inbox' && req.method === 'GET') {
      return send(res, 200, await liveInbox())
    }
    if (url.pathname === '/api/draft' && req.method === 'POST') {
      const { item } = await readJson(req)
      return send(res, 200, { draft: item ? await aiDraft(item) : '' })
    }
    if (url.pathname === '/api/send' && req.method === 'POST') {
      const { itemId, source, text } = await readJson(req)
      let delivered = false
      if (source === 'telegram' && TG_TOKEN && state.tgChatByItem.has(itemId)) {
        const r = await tgApi('sendMessage', { chat_id: state.tgChatByItem.get(itemId), text })
        delivered = !!r
      }
      state.outbox.push({ itemId, source, text, delivered, at: new Date().toISOString() })
      return send(res, 200, { ok: true, delivered })
    }
    if (url.pathname === '/api/stt' && req.method === 'POST') {
      const { audioBase64 } = await readJson(req)
      if (!STT_API_URL) return send(res, 200, { transcript: null, error: 'STT not configured on server — use the companion page or set STT_API_URL' })
      // Forward raw audio to a Whisper-compatible endpoint.
      const form = new FormData()
      form.append('file', new Blob([Buffer.from(audioBase64, 'base64')], { type: 'audio/wav' }), 'voice.wav')
      form.append('model', 'whisper-1')
      const r = await fetch(STT_API_URL, { method: 'POST', headers: STT_API_KEY ? { authorization: `Bearer ${STT_API_KEY}` } : {}, body: form })
      const j = await r.json().catch(() => null)
      return send(res, 200, { transcript: j?.text ?? null })
    }
    if (url.pathname === '/api/companion' && req.method === 'POST') {
      const { text } = await readJson(req)
      state.companion = { text: (text ?? '').slice(0, 400), at: Date.now() }
      return send(res, 200, { ok: true })
    }
    if (url.pathname === '/api/companion/latest' && req.method === 'GET') {
      const since = Number(url.searchParams.get('since') ?? 0)
      return send(res, 200, state.companion.at > since ? state.companion : { text: '', at: state.companion.at })
    }
    if (url.pathname === '/api/pair' && req.method === 'POST') {
      const code = String(Math.floor(100000 + Math.random() * 900000))
      state.pairCodes.set(code, Date.now())
      return send(res, 200, { code, instructions: `Open your Glance Telegram bot and send: /pair ${code}` })
    }
    if (url.pathname === '/companion' && req.method === 'GET') {
      return send(res, 200, readFileSync(join(here, 'companion.html'), 'utf8'), 'text/html')
    }
    if (url.pathname === '/api/outbox' && req.method === 'GET') {
      return send(res, 200, state.outbox)
    }
    return send(res, 404, { error: 'not found' })
  } catch (e) {
    return send(res, 500, { error: String(e) })
  }
})

server.listen(PORT, () => {
  console.log(`Glance backend on http://localhost:${PORT} (telegram=${TG_TOKEN ? 'live' : 'demo'}, gmail=${GOOGLE_TOKEN ? 'live' : 'demo'}, llm=${GEMINI_KEY ? 'gemini' : 'templates'}, stt=${STT_API_URL ? 'live' : 'companion'})`)
})
