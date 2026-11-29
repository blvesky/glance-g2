// Glance — a 30-second meeting brief + 30-second inbox zero for Even G2.
//
// One text container, one thing on screen, one action per screen:
//   Tap          primary action (open / approve / send)
//   Double tap   next item / skip (root page: system exit dialog)
//   Long press   voice reply (glasses mic -> backend STT, or phone companion)
//   Swipe        same as double tap on hardware (scroll events)
//
// Data comes from the Glance backend (Telegram Bot API + Gmail + Calendar,
// AI drafts, real sends). If the backend is unreachable, bundled demo data
// keeps the full flow working end to end.

import {
  waitForEvenAppBridge,
  TextContainerProperty,
  TextContainerUpgrade,
  CreateStartUpPageContainer,
  OsEventTypeList,
  AudioInputSource,
} from '@evenrealities/even_hub_sdk'
import {
  fetchBrief,
  fetchInbox,
  fetchDraft,
  sendReply,
  fetchCompanionTranscript,
  transcribeAudio,
  type BriefData,
  type InboxItem,
} from './data'

// ---------------------------------------------------------------- helpers
const W = 38 // chars per line on the 576px mono display
function wrap(text: string, width = W): string[] {
  const out: string[] = []
  for (const raw of text.split('\n')) {
    let line = ''
    for (let word of raw.split(/\s+/)) {
      if (!word) continue
      // Force-break words longer than the line (URLs, long tokens).
      while (word.length > width) {
        if (line) out.push(line.trim())
        out.push(word.slice(0, width))
        word = word.slice(width)
        line = ''
      }
      if (!word) continue
      if (line && (line + ' ' + word).trim().length > width) {
        out.push(line.trim())
        line = word
      } else {
        line = line ? line + ' ' + word : word
      }
    }
    if (line) out.push(line.trim())
  }
  return out
}
function block(lines: string[]): string {
  return lines.flatMap((l) => wrap(l)).slice(0, 10).join('\n')
}
/** Wrap text and clamp to maxLines, marking truncation with an ellipsis. */
function clampLines(text: string, maxLines: number): string[] {
  const lines = wrap(text)
  if (lines.length <= maxLines) return lines
  const kept = lines.slice(0, maxLines)
  kept[maxLines - 1] = kept[maxLines - 1].slice(0, Math.max(0, W - 1)) + '…'
  return kept
}
/** Encode raw 16-bit PCM chunks as one base64 WAV file (Whisper-ready). */
function encodeWavBase64(chunks: Uint8Array[], sampleRate = 16000): string {
  const pcmLen = chunks.reduce((sum, c) => sum + c.byteLength, 0)
  const buf = new ArrayBuffer(44 + pcmLen)
  const view = new DataView(buf)
  const writeStr = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i))
  }
  writeStr(0, 'RIFF')
  view.setUint32(4, 36 + pcmLen, true)
  writeStr(8, 'WAVE')
  writeStr(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true) // PCM
  view.setUint16(22, 1, true) // mono
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  writeStr(36, 'data')
  view.setUint32(40, pcmLen, true)
  const out = new Uint8Array(buf)
  let offset = 44
  for (const c of chunks) {
    out.set(c, offset)
    offset += c.byteLength
  }
  let bin = ''
  for (let i = 0; i < out.length; i += 8192) {
    bin += String.fromCharCode(...out.subarray(i, i + 8192))
  }
  return btoa(bin)
}
const srcTag = (i: InboxItem) => (i.source === 'telegram' ? '[TG]' : '[MAIL]')
const prioTag = (i: InboxItem) => (i.priority === 'now' ? '!! NOW' : i.priority === 'today' ? '· today' : '· fyi')

// ---------------------------------------------------------------- state
type Screen = 'loading' | 'home' | 'brief' | 'inbox' | 'detail' | 'voice' | 'confirm' | 'zero'
let screen: Screen = 'loading'
let brief: BriefData | null = null
let inbox: InboxItem[] = []
let cursor = 0
let handled = new Set<string>()
let sentCount = 0
let skippedCount = 0
let pendingText = '' // reply text awaiting confirmation
let draftLoading = false
let flowStartedAt = 0 // inbox-zero timer
let lastShownSecond = -1
let voiceStartedAt = 0
let audioChunks: Uint8Array[] = []
let waitingSince = 0

const current = () => inbox[cursor]
const remaining = () => inbox.filter((i) => !handled.has(i.id))

function nextUnhandled(from: number): number {
  for (let k = 0; k < inbox.length; k++) {
    const idx = (from + k) % inbox.length
    if (!handled.has(inbox[idx].id)) return idx
  }
  return -1
}

function elapsed(): string {
  if (!flowStartedAt) return '0:00'
  const s = Math.floor((Date.now() - flowStartedAt) / 1000)
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

// ---------------------------------------------------------------- screens
function renderText(): string {
  switch (screen) {
    case 'loading':
      return block(['GLANCE', '', 'Loading your day…'])
    case 'home': {
      if (!brief) return block(['GLANCE', '', 'Loading…'])
      const m = brief.meeting
      return block([
        'GLANCE — your next hour',
        '',
        `NEXT: ${m.title}`,
        `in ${m.startsInMin} min · ${m.durationMin} min`,
        m.attendees.join(', '),
        '',
        `Unread: ${brief.unreadTelegram} Telegram · ${brief.unreadMail} Mail`,
        '',
        'Tap: 30-sec brief',
      ])
    }
    case 'brief': {
      if (!brief) return ''
      const m = brief.meeting
      return block([
        `BRIEF — ${m.title}`,
        `in ${m.startsInMin} min · ${m.location}`,
        '',
        ...m.briefPoints.map((p) => `• ${p}`),
        '',
        m.prepAsk,
        '',
        'Tap: inbox · 2xTap: back',
      ])
    }
    case 'inbox': {
      const item = current()
      if (!item) return block(['INBOX ZERO', '', 'Nothing left.'])
      const n = remaining().length
      return block([
        `INBOX ${elapsed()} — ${n} to go`,
        '',
        `${srcTag(item)} ${item.from}`,
        item.chat ?? item.subject ?? '',
        '',
        item.summary,
        prioTag(item),
        '',
        'Tap: open · 2xTap: next',
      ])
    }
    case 'detail': {
      const item = current()
      if (!item) return ''
      // Budget: header 1 + body ≤3 + draft ≤3 + hints 2 + blanks 2 = 11 max.
      // Shrink the draft first, then the body, so the two hint lines
      // are never sliced off the bottom of the 10-line display.
      let bodyLines = clampLines(item.body, 3)
      let draftLines = draftLoading ? ['AI is drafting…'] : clampLines(`AI draft: ${item.draft}`, 3)
      const total = () => 1 + 1 + bodyLines.length + 1 + draftLines.length + 2
      while (total() > 10 && draftLines.length > 1) draftLines = clampLines(`AI draft: ${item.draft}`, draftLines.length - 1)
      while (total() > 10 && bodyLines.length > 1) bodyLines = clampLines(item.body, bodyLines.length - 1)
      return block([
        `${srcTag(item)} ${item.from} · ${item.minutesAgo}m ago`,
        '',
        ...bodyLines,
        '',
        ...draftLines,
        'Tap: send draft · Hold: voice',
        'Double-tap: skip',
      ])
    }
    case 'voice': {
      const secs = voiceStartedAt ? Math.floor((Date.now() - voiceStartedAt) / 1000) : 0
      if (voiceStartedAt) {
        return block([
          'LISTENING…',
          '',
          `Recording ${secs}s`,
          'Speak your reply now.',
          '',
          'Release to stop.',
        ])
      }
      return block([
        'VOICE REPLY',
        '',
        'Transcribing…',
        '(mic -> STT, or phone',
        'companion dictation)',
        '',
        'Tap: cancel',
      ])
    }
    case 'confirm': {
      const item = current()
      if (!item) return ''
      return block([
        `SEND to ${item.from}?`,
        `${srcTag(item)} ${item.chat ?? item.subject ?? ''}`,
        '',
        pendingText,
        '',
        'Tap: SEND',
        'Double-tap: cancel',
      ])
    }
    case 'zero':
      return block([
        'INBOX ZERO ✓',
        '',
        `Cleared in ${elapsed()}`,
        `${sentCount} replied · ${skippedCount} skipped`,
        '',
        'No phone. No typing.',
        'Just a glance.',
        '',
        'Tap: home',
      ])
  }
}

// ---------------------------------------------------------------- bridge
const bridge = await waitForEvenAppBridge()

async function render() {
  await bridge.textContainerUpgrade(
    new TextContainerUpgrade({ containerID: 1, containerName: 'main', content: renderText() }),
  )
}

const mainText = new TextContainerProperty({
  xPosition: 0,
  yPosition: 0,
  width: 576,
  height: 288,
  borderWidth: 0,
  borderColor: 5,
  paddingLength: 4,
  containerID: 1,
  containerName: 'main',
  content: 'GLANCE\n\nLoading your day…',
  isEventCapture: 1,
})

const result = await bridge.createStartUpPageContainer(
  new CreateStartUpPageContainer({ containerTotalNum: 1, textObject: [mainText] }),
)
if (result !== 0) console.error('createStartUpPageContainer failed:', result)

const [b, items] = await Promise.all([fetchBrief(), fetchInbox()])
brief = b
inbox = items
screen = 'home'
await render()

// 1s ticker for the inbox-zero clock (flicker-free upgrades only on change)
setInterval(async () => {
  if ((screen === 'inbox' || screen === 'detail') && flowStartedAt) {
    const s = Math.floor((Date.now() - flowStartedAt) / 1000)
    if (s !== lastShownSecond) {
      lastShownSecond = s
      await render()
    }
  }
  if (screen === 'voice' && voiceStartedAt) await render()
}, 500)

// ---------------------------------------------------------------- actions
async function openDetail() {
  const item = current()
  if (!item) return
  screen = 'detail'
  draftLoading = !item.draft
  await render()
  if (draftLoading) {
    item.draft = await fetchDraft(item)
    draftLoading = false
    if (screen === 'detail') await render()
  }
}

async function startFlow() {
  if (!flowStartedAt) flowStartedAt = Date.now()
  const idx = nextUnhandled(0)
  if (idx === -1) {
    screen = 'zero'
  } else {
    cursor = idx
    screen = 'inbox'
  }
  await render()
}

async function markHandled(kind: 'sent' | 'skipped') {
  const item = current()
  if (item) handled.add(item.id)
  if (kind === 'sent') sentCount += 1
  else skippedCount += 1
  const idx = nextUnhandled(cursor + 1)
  if (idx === -1) {
    screen = 'zero'
  } else {
    cursor = idx
    screen = 'inbox'
  }
  await render()
}

async function startVoice() {
  const item = current()
  if (!item) return
  screen = 'voice'
  voiceStartedAt = Date.now()
  audioChunks = []
  await render()
  await bridge.audioControl(true, AudioInputSource.Glasses)
}

async function stopVoice() {
  await bridge.audioControl(false)
  voiceStartedAt = 0
  waitingSince = Date.now()
  await render()
  // Path 1: real STT on the captured mic audio (backend Whisper-compatible).
  if (audioChunks.length) {
    const transcript = await transcribeAudio(encodeWavBase64(audioChunks))
    if (transcript) {
      pendingText = transcript
      screen = 'confirm'
      await render()
      return
    }
  }
  // Path 2: phone companion dictation (Web Speech API) — poll briefly.
  const since = waitingSince - 5000
  for (let i = 0; i < 30 && screen === 'voice'; i++) {
    const latest = await fetchCompanionTranscript(since)
    if (latest?.text) {
      pendingText = latest.text
      screen = 'confirm'
      await render()
      return
    }
    await new Promise((r) => setTimeout(r, 1000))
  }
  if (screen === 'voice') {
    screen = 'detail'
    await render()
  }
}

// ---------------------------------------------------------------- events
// Input arrives on two channels depending on surface / simulator:
//   - textEvent (container events), or
//   - sysEvent (temple / R1 ring events).
// CLICK_EVENT is 0, and 0 is normalized away in the event JSON — so a
// sysEvent that carries an eventSource but no eventType IS a click.
// Both channels are normalized into one gesture stream, with a short
// debounce so a press reported on both channels only acts once.
let lastGestureAt = 0

type Gesture = 'click' | 'up' | 'down' | 'double' | 'longStart' | 'longEnd'

function normalizeGesture(event: any): Gesture | null {
  const t = event.textEvent
  if (t && t.containerID === 1) {
    switch (t.eventType) {
      case OsEventTypeList.CLICK_EVENT:
      case undefined:
        return 'click'
      case OsEventTypeList.SCROLL_TOP_EVENT:
        return 'up'
      case OsEventTypeList.SCROLL_BOTTOM_EVENT:
        return 'down'
      case OsEventTypeList.DOUBLE_CLICK_EVENT:
        return 'double'
    }
  }
  const s = event.sysEvent
  if (s) {
    switch (s.eventType) {
      case OsEventTypeList.CLICK_EVENT:
        return 'click'
      case undefined:
        return s.eventSource !== undefined ? 'click' : null
      case OsEventTypeList.SCROLL_TOP_EVENT:
        return 'up'
      case OsEventTypeList.SCROLL_BOTTOM_EVENT:
        return 'down'
      case OsEventTypeList.DOUBLE_CLICK_EVENT:
        return 'double'
      case OsEventTypeList.LONG_PRESS_EVENT:
        return 'longStart'
      case OsEventTypeList.LONG_PRESS_RELEASE_EVENT:
        return 'longEnd'
    }
  }
  return null
}

bridge.onEvenHubEvent(async (event) => {
  // Mic audio stream (PCM chunks) while recording.
  const audio = (event as any).audioEvent
  if (audio?.audioPcm && voiceStartedAt) {
    try {
      const bytes = audio.audioPcm instanceof Uint8Array ? audio.audioPcm : new Uint8Array(audio.audioPcm)
      if (bytes.byteLength) audioChunks.push(bytes)
    } catch { /* keep recording */ }
    return
  }

  const gesture = normalizeGesture(event)
  if (!gesture) return
  const now = Date.now()
  if (gesture !== 'longEnd' && now - lastGestureAt < 250) return
  lastGestureAt = now

  if (gesture === 'longStart') {
    if (screen === 'detail') await startVoice()
    return
  }
  if (gesture === 'longEnd') {
    if (screen === 'voice' && voiceStartedAt) await stopVoice()
    return
  }

  if (gesture === 'click') {
    switch (screen) {
      case 'home':
        screen = 'brief'
        await render()
        break
      case 'brief':
        await startFlow()
        break
      case 'inbox':
        await openDetail()
        break
      case 'detail': {
        const item = current()
        if (item && item.draft) {
          pendingText = item.draft
          screen = 'confirm'
          await render()
        }
        break
      }
      case 'voice':
        if (!voiceStartedAt) {
          screen = 'detail'
          await render()
        }
        break
      case 'confirm': {
        const item = current()
        if (item) await sendReply(item, pendingText)
        await markHandled('sent')
        break
      }
      case 'zero':
        screen = 'home'
        flowStartedAt = 0
        handled.clear()
        sentCount = 0
        skippedCount = 0
        await render()
        break
    }
    return
  }

  if (gesture === 'down') {
    if (screen === 'home') await startFlow()
    else if (screen === 'inbox') {
      const idx = nextUnhandled(cursor + 1)
      if (idx !== -1) {
        cursor = idx
        await render()
      }
    } else if (screen === 'detail') {
      await markHandled('skipped')
    }
    return
  }

  if (gesture === 'up') {
    if (screen === 'inbox') {
      for (let idx = cursor - 1; idx >= 0; idx--) {
        if (!handled.has(inbox[idx].id)) {
          cursor = idx
          break
        }
      }
      await render()
    }
    return
  }

  if (gesture === 'double') {
    if (screen === 'home') {
      // Root page: mode 1 = system exit-confirmation dialog (required).
      await bridge.shutDownPageContainer(1)
    } else if (screen === 'inbox') {
      // Next item (in the simulator, swipes scroll text instead —
      // double-tap is the reliable "next" on every surface).
      const idx = nextUnhandled(cursor + 1)
      if (idx !== -1) {
        cursor = idx
        await render()
      }
    } else if (screen === 'detail') {
      await markHandled('skipped')
    } else if (screen === 'confirm') {
      screen = 'detail'
      await render()
    } else if (screen === 'voice') {
      if (voiceStartedAt) await bridge.audioControl(false)
      voiceStartedAt = 0
      screen = 'detail'
      await render()
    } else {
      screen = 'home'
      await render()
    }
  }
})
