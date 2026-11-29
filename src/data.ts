// Glance — shared types + bundled demo dataset + API client.
// The glasses app talks to the Glance backend (server/server.mjs).
// If the backend is unreachable (e.g. packaged .ehpk demo), it falls back
// to the bundled dataset below so the full flow still runs end to end.

export interface Meeting {
  title: string
  startsInMin: number
  durationMin: number
  attendees: string[]
  location: string
  briefPoints: string[]
  prepAsk: string
}

export interface InboxItem {
  id: string
  source: 'telegram' | 'gmail'
  from: string
  chat?: string // telegram chat title / thread label
  subject?: string // gmail subject
  body: string
  summary: string // one line, fits the glasses
  priority: 'now' | 'today' | 'fyi'
  minutesAgo: number
  draft: string // suggested reply (AI draft, editable by voice)
}

export interface BriefData {
  meeting: Meeting
  unreadTelegram: number
  unreadMail: number
}

export const DEMO_MEETING: Meeting = {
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

export const DEMO_INBOX: InboxItem[] = [
  {
    id: 'tg-1',
    source: 'telegram',
    from: 'Sarah Kim',
    chat: 'Product Core',
    body: 'Running 10 min late to the roadmap review — can we start with the launch date item without me?',
    summary: 'Sarah: 10 min late, start w/o her?',
    priority: 'now',
    minutesAgo: 2,
    draft: 'No problem — we will start with the launch date and loop you in when you join.',
  },
  {
    id: 'gm-1',
    source: 'gmail',
    from: 'Kenji Watanabe',
    subject: 'API freeze sign-off needed today',
    body: 'To freeze the v2 API for the Nov 12 launch I need your explicit sign-off today. One line reply is enough.',
    summary: 'Kenji: API freeze sign-off today',
    priority: 'now',
    minutesAgo: 14,
    draft: 'Approved — freeze the v2 API as specced. Thanks for flagging early.',
  },
  {
    id: 'tg-2',
    source: 'telegram',
    from: 'Dubai Founders',
    chat: 'Channel digest',
    body: 'Digest: 3 new posts — G2 dev grants open, TON payouts guide updated, Daos Hub demo day photos.',
    summary: 'Digest: grants, TON guide, photos',
    priority: 'fyi',
    minutesAgo: 31,
    draft: 'Saved for later.',
  },
  {
    id: 'gm-2',
    source: 'gmail',
    from: 'Maria Lopez',
    subject: 'New onboarding mockups ready',
    body: 'Mockups for the new onboarding flow are in Drive. No rush — feedback by Friday would be great.',
    summary: 'Maria: mockups ready, due Fri',
    priority: 'today',
    minutesAgo: 47,
    draft: 'Thanks Maria — I will review tonight and send notes before Friday.',
  },
  {
    id: 'gm-3',
    source: 'gmail',
    from: 'Finance Ops',
    subject: 'Infra invoice +8% — confirm?',
    body: 'This month\'s infra invoice is 8% over plan (GPU burst). Reply CONFIRM to approve or flag for review.',
    summary: 'Finance: invoice +8%, confirm?',
    priority: 'today',
    minutesAgo: 63,
    draft: 'CONFIRM — approved. The burst was the launch load test.',
  },
  {
    id: 'tg-3',
    source: 'telegram',
    from: 'Alex Rivera',
    chat: 'Direct',
    body: 'Sent you the user interview notes. The glanceable inbox idea got the strongest reaction, btw.',
    summary: 'Alex: interview notes sent',
    priority: 'fyi',
    minutesAgo: 95,
    draft: 'Got them — reading tonight, thanks!',
  },
]

export const DEMO_BRIEF: BriefData = {
  meeting: DEMO_MEETING,
  unreadTelegram: DEMO_INBOX.filter((i) => i.source === 'telegram').length,
  unreadMail: DEMO_INBOX.filter((i) => i.source === 'gmail').length,
}

// ---- API client ------------------------------------------------------------

const API_BASE = (import.meta as any).env?.VITE_API_BASE ?? ''

async function api<T>(path: string, init?: RequestInit): Promise<T | null> {
  try {
    const res = await fetch(`${API_BASE}${path}`, {
      ...init,
      headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
    })
    if (!res.ok) return null
    return (await res.json()) as T
  } catch {
    return null
  }
}

export async function fetchBrief(): Promise<BriefData> {
  return (await api<BriefData>('/api/brief')) ?? DEMO_BRIEF
}

export async function fetchInbox(): Promise<InboxItem[]> {
  return (await api<InboxItem[]>('/api/inbox')) ?? DEMO_INBOX
}

/** Ask the backend for an AI draft (LLM when configured, smart templates otherwise). */
export async function fetchDraft(item: InboxItem): Promise<string> {
  const out = await api<{ draft: string }>('/api/draft', {
    method: 'POST',
    body: JSON.stringify({ item }),
  })
  return out?.draft ?? item.draft
}

/** Send a reply through the backend. Returns true on success. */
export async function sendReply(item: InboxItem, text: string): Promise<boolean> {
  const out = await api<{ ok: boolean }>('/api/send', {
    method: 'POST',
    body: JSON.stringify({ itemId: item.id, source: item.source, text }),
  })
  // Offline/demo fallback: the flow still completes locally.
  return out?.ok ?? true
}

/** Poll the phone companion for a dictated/typed transcript (voice fallback path). */
export async function fetchCompanionTranscript(since: number): Promise<{ text: string; at: number } | null> {
  return api<{ text: string; at: number }>(`/api/companion/latest?since=${since}`)
}

/** Upload captured mic audio (base64 WAV) for speech-to-text on the backend. */
export async function transcribeAudio(wavBase64: string): Promise<string | null> {
  const out = await api<{ transcript: string | null }>('/api/stt', {
    method: 'POST',
    body: JSON.stringify({ audioBase64: wavBase64 }),
  })
  return out?.transcript ?? null
}
