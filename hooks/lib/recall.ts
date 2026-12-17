// recall: one tool the model can call to search every earlier conversation on this machine, by words
// and dates, and open the messages around a hit. The index is plain JSONL parts in <data>/recall/,
// one record per message (user and assistant text, tool calls as one line, agent notices), built in
// the background from the transcripts under ~/.claude/projects. Those are only read, never written.
// No database and no model calls.

import type { EngineInterface } from 'claude-code'
import { joinPath } from './cache'
import { visibleText } from './summaries'
import { capText } from './text'
import { rowEvents } from './transcript'

export type Who = 'u' | 'a' | 't' | 'n'
export type Rec = { t: string; w: Who; x: string }
/** One index file: some records of one session. `key` grows with each part written, so it orders a session's parts. */
type Part = { name: string; session: string; key: number; first: string; last: string; n: number; bytes: number }
type FileState = { offset: number; size: number; session: string; project: string; title?: string }
export type Manifest = { v: 2; files: Record<string, FileState>; parts: Part[]; next: number }

const CHUNK = 4 * 1024 * 1024
const CAP: Record<Who, number> = { u: 6000, a: 8000, t: 300, n: 3000 }
const LABEL: Record<Who, string> = { u: 'user', a: 'assistant', t: 'tool', n: 'notice' }
const MERGE_AT = 20
/** Most bytes in one index file: $.fs writes at most 4 MiB at once. */
const PART_MAX = 3 * 1024 * 1024
/** Parts under this size count as small and get merged. */
const SMALL = 1024 * 1024
const LOCK_MS = 120000
const WANTED = new Set(['user', 'assistant', 'attachment', 'custom-title'])

type Json = Record<string, unknown>
const isObj = (v: unknown): v is Json => v !== null && typeof v === 'object' && !Array.isArray(v)
const str = (v: unknown): string => (typeof v === 'string' ? v : '')

export const RECALL_TOOL = 'recall'

export const RECALL_DESCRIPTION =
  'Search every earlier Claude Code conversation on this machine: this session from before its compactions and ' +
  'all older sessions. Give words to find (all must appear, any case; "quotes" for an exact phrase), a time range, ' +
  'or both. A time range with no words lists what the user asked in it. Each hit has an id; call again with open ' +
  'set to that id to read the messages around it. Use it instead of guessing when you need an exact detail, number, ' +
  'decision or wording from earlier, or what happened on a given day.'

export const RECALL_SCHEMA = {
  type: 'object',
  properties: {
    query: { type: 'string', description: 'Words to find. "quotes" keep a phrase together.' },
    since: { type: 'string', description: 'Start of the range: 3h, 10d, 3w, 2m, or a date like 2026-11-20.' },
    until: { type: 'string', description: 'End of the range, same forms; a plain date includes that day.' },
    who: { type: 'string', enum: ['user', 'assistant', 'any'], description: 'Whose messages to search. Default any.' },
    scope: { type: 'string', enum: ['all', 'this'], description: 'All sessions (default) or only this one.' },
    open: { type: 'string', description: 'A hit id from an earlier result: shows the messages around it.' },
  },
  additionalProperties: false,
}

/** The part of $.fs recall uses, so tests can hand in a plain one. */
export type RecallFs = Pick<EngineInterface['fs'], 'read' | 'write' | 'list' | 'remove'>

type ReadOpts = { as?: 'text' | 'bytes'; offset?: number; length?: number }

/** recall's file calls on the engine. Each spells $.fs at the call, as the engine wants. */
export function engineFs($: EngineInterface): RecallFs {
  return {
    read: ((p: string, o?: ReadOpts) => (o === undefined ? $.fs.read(p) : $.fs.read(p, o as never))) as RecallFs['read'],
    write: ((p: string, d: string, o?: { ifVersion: number }) => (o === undefined ? $.fs.write(p, d) : $.fs.write(p, d, o))) as RecallFs['write'],
    remove: ((p: string, o?: { ifVersion: number }) => (o === undefined ? $.fs.remove(p) : $.fs.remove(p, o))) as RecallFs['remove'],
    list: ((p?: string) => $.fs.list(p)) as RecallFs['list'],
  }
}

export type RecallInput = { query?: string; since?: string; until?: string; who?: string; scope?: string; open?: string }

// ---------------------------------------------------------------------------------------------------------
// Building the index

/** The folder that holds every project's transcripts: two levels above this session's transcript. */
export function projectsDirOf(transcriptPath: string): string {
  const parts = transcriptPath.replace(/\\/g, '/').split('/')
  return parts.slice(0, -2).join('/')
}

/** Records of complete transcript lines. `title` gets the session's custom title if a line sets one. */
export function recordsOf(text: string, out: Rec[], meta: { title?: string }): void {
  const names = new Map<string, string>()
  for (const line of text.split('\n')) {
    if (line.length < 2 || line.charCodeAt(0) !== 123) continue
    if (line.startsWith('{"type":"')) {
      const end = line.indexOf('"', 9)
      if (!WANTED.has(line.slice(9, end))) continue
    }
    let d: unknown
    try {
      d = JSON.parse(line)
    } catch {
      continue
    }
    if (!isObj(d) || d.isSidechain === true) continue
    if (d.type === 'custom-title') {
      if (str(d.customTitle)) meta.title = str(d.customTitle)
      continue
    }
    const t = str(d.timestamp)
    for (const e of rowEvents(d, names)) {
      let w: Who
      let x: string
      if (e.kind === 'user') [w, x] = ['u', visibleText(e)]
      else if (e.kind === 'command') [w, x] = ['u', e.s4]
      else if (e.kind === 'assistant') [w, x] = ['a', visibleText(e)]
      else if (e.kind === 'tool_use') [w, x] = ['t', e.s4]
      else if (e.kind === 'notification') [w, x] = ['n', e.s4]
      else continue
      x = x.trim()
      if (x) out.push({ t, w, x: capText(x, CAP[w]) })
    }
  }
}

function b64ToBytes(b64: string): Uint8Array {
  const f = (Uint8Array as unknown as { fromBase64?: (s: string) => Uint8Array }).fromBase64
  if (f) return f(b64)
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

export function newManifest(): Manifest {
  return { v: 2, files: {}, parts: [], next: 1 }
}

export async function loadManifest(fs: RecallFs, dir: string): Promise<Manifest> {
  try {
    const m = JSON.parse(await fs.read(joinPath(dir, 'index.json'))) as Manifest
    if (m.v === 2 && isObj(m.files) && Array.isArray(m.parts) && typeof m.next === 'number') return m
  } catch {
    // none yet
  }
  return newManifest()
}

async function saveManifest(fs: RecallFs, dir: string, m: Manifest): Promise<void> {
  await fs.write(joinPath(dir, 'index.json'), JSON.stringify(m))
}

function parseRecs(text: string): Rec[] {
  const out: Rec[] = []
  for (const line of text.split('\n')) {
    if (!line) continue
    try {
      out.push(JSON.parse(line) as Rec)
    } catch {
      // a torn line: skip
    }
  }
  return out
}

/** Records as index files of at most PART_MAX bytes each, added to the manifest. */
async function writeParts(fs: RecallFs, dir: string, m: Manifest, session: string, recs: readonly Rec[]): Promise<void> {
  let lines: string[] = []
  let bytes = 0
  let from = 0
  const flush = async (to: number): Promise<void> => {
    if (lines.length === 0) return
    const key = m.next++
    const name = `${session}.${key}.jsonl`
    await fs.write(joinPath(dir, name), lines.join('\n') + '\n')
    m.parts.push({ name, session, key, first: (recs[from] as Rec).t, last: (recs[to - 1] as Rec).t, n: to - from, bytes })
    lines = []
    bytes = 0
    from = to
  }
  for (let i = 0; i < recs.length; i++) {
    const line = JSON.stringify(recs[i])
    const size = new TextEncoder().encode(line).length + 1
    if (bytes + size > PART_MAX) await flush(i)
    lines.push(line)
    bytes += size
  }
  await flush(recs.length)
}

/**
 * A session's newest small parts merged when there are many ($.fs has no append, so each update adds a part).
 * Only the trailing run of small parts, so the order of the session's records stays as it was.
 */
async function mergeParts(fs: RecallFs, dir: string, m: Manifest, session: string): Promise<void> {
  const mine = m.parts.filter(p => p.session === session).sort((a, b) => a.key - b.key)
  let i = mine.length
  while (i > 0 && (mine[i - 1] as Part).bytes < SMALL) i--
  const tail = mine.slice(i)
  if (tail.length < MERGE_AT) return
  const recs: Rec[] = []
  for (const p of tail) recs.push(...parseRecs(await fs.read(joinPath(dir, p.name))))
  const old = new Set(tail.map(p => p.name))
  m.parts = m.parts.filter(p => !old.has(p.name))
  await writeParts(fs, dir, m, session, recs)
  await saveManifest(fs, dir, m)
  for (const p of tail) await fs.remove(joinPath(dir, p.name)).catch(() => undefined)
}

type Transcript = { path: string; project: string; session: string; size: number }

/** Top-level session transcripts (subagents' live in deeper folders and are left out). */
async function listTranscripts(fs: RecallFs, projects: string): Promise<Transcript[]> {
  const out: Transcript[] = []
  let dirs
  try {
    dirs = await fs.list(projects)
  } catch {
    return out
  }
  for (const d of dirs) {
    if (d.kind !== 'dir') continue
    let files
    try {
      files = await fs.list(`${projects}/${d.name}`)
    } catch {
      continue
    }
    for (const f of files) {
      if (f.kind === 'file' && f.name.endsWith('.jsonl')) {
        out.push({ path: `${projects}/${d.name}/${f.name}`, project: d.name, session: f.name.slice(0, -6), size: f.size })
      }
    }
  }
  return out
}

export type UpdateResult = { files: number; filesLeft: number; read: number; records: number; isDone: boolean; isLocked?: boolean }

/** Takes the index lock: written only while absent; a lock older than LOCK_MS (a crashed run) is broken. */
async function takeLock(fs: RecallFs, lock: string, now: number): Promise<boolean> {
  const first = await fs.write(lock, String(now), { ifVersion: 0 })
  if (first.isSet) return true
  let at = NaN
  try {
    at = Number(await fs.read(lock))
  } catch {
    // gone meanwhile
  }
  if (Number.isFinite(at) && now - at < LOCK_MS) return false
  await fs.remove(lock, { ifVersion: first.version }).catch(() => undefined)
  return (await fs.write(lock, String(now), { ifVersion: 0 })).isSet
}

/**
 * Reads what is new in the transcripts into the index, each file from where the index left it. Stops after `maxMs` (also in the middle of a file) and picks up there
 * next time. `only` limits it to one transcript. A lock file keeps two sessions from updating at once.
 */
export async function updateIndex(fs: RecallFs, dir: string, projects: string, opts: { maxMs?: number; only?: string } = {}): Promise<UpdateResult> {
  const t0 = Date.now()
  const late = (): boolean => opts.maxMs !== undefined && Date.now() - t0 > opts.maxMs
  const res: UpdateResult = { files: 0, filesLeft: 0, read: 0, records: 0, isDone: true }
  const lock = joinPath(dir, 'lock')
  if (!(await takeLock(fs, lock, t0))) return { ...res, isDone: false, isLocked: true }
  try {
    const m = await loadManifest(fs, dir)
    const all = await listTranscripts(fs, projects)
    res.files = all.length
    const norm = (x: string): string => x.replace(/\\/g, '/').toLowerCase()
    const files = opts.only === undefined ? all : all.filter(f => norm(f.path) === norm(opts.only as string))
    const todo = files.filter(f => f.size !== (m.files[f.path]?.size ?? -1))
    res.filesLeft = todo.length
    for (const f of todo) {
      if (late()) {
        res.isDone = false
        break
      }
      const size = f.size
      const st: FileState = m.files[f.path] ?? { offset: 0, size: 0, session: f.session, project: f.project }
      if (size < st.offset) {
        // Rewritten from the start: drop what we had for it.
        for (const p of m.parts.filter(p => p.session === f.session)) await fs.remove(joinPath(dir, p.name)).catch(() => undefined)
        m.parts = m.parts.filter(p => p.session !== f.session)
        st.offset = 0
      }
      const start = st.offset
      const recs: Rec[] = []
      const meta: { title?: string } = { title: st.title }
      const dec = new TextDecoder()
      let pending: Uint8Array = new Uint8Array(0)
      let pos = start
      let done = start
      while (pos < size) {
        if (late()) {
          res.isDone = false
          break
        }
        const got = await fs.read(f.path, { as: 'bytes', offset: pos, length: Math.min(CHUNK, size - pos) })
        const bytes = b64ToBytes(got.base64)
        if (bytes.length === 0) break
        pos += bytes.length
        let buf: Uint8Array = bytes
        if (pending.length > 0) {
          buf = new Uint8Array(pending.length + bytes.length)
          buf.set(pending)
          buf.set(bytes, pending.length)
        }
        const nl = buf.lastIndexOf(10)
        if (nl === -1) {
          pending = buf
          continue
        }
        recordsOf(dec.decode(buf.subarray(0, nl + 1)), recs, meta)
        pending = buf.slice(nl + 1)
        done = pos - pending.length
      }
      res.read += done - start
      if (recs.length > 0) {
        await writeParts(fs, dir, m, f.session, recs)
        res.records += recs.length
      }
      // A file read to its end is marked with its size; one stopped early (or ending in a half-written line) with
      // where it stopped, so the next update reads on from there.
      m.files[f.path] = { offset: done, size: done === size ? size : done, session: f.session, project: f.project, ...(meta.title ? { title: meta.title } : {}) }
      if (done === size) res.filesLeft--
      await saveManifest(fs, dir, m)
      await mergeParts(fs, dir, m, f.session)
      await fs.write(lock, String(Date.now()))
    }
  } finally {
    await fs.remove(lock).catch(() => undefined)
  }
  return res
}

// ---------------------------------------------------------------------------------------------------------
// Searching

/** A time like 3w / 10d / 2026-11-20 as an ISO string; `end` makes a plain date cover its whole day. */
export function parseWhen(s: string | undefined, now: number, end = false): string | undefined {
  if (!s || !s.trim()) return undefined
  const m = /^(\d+)\s*([hdwmy])$/.exec(s.trim())
  if (m) {
    const n = Number(m[1])
    const unit = { h: 3600e3, d: 86400e3, w: 7 * 86400e3, m: 30 * 86400e3, y: 365 * 86400e3 }[m[2] as 'h' | 'd' | 'w' | 'm' | 'y']
    return new Date(now - n * unit).toISOString()
  }
  const plain = /^\d{4}-\d{2}-\d{2}$/.test(s.trim())
  const d = plain ? new Date(`${s.trim()}T00:00:00`) : new Date(s.trim())
  if (Number.isNaN(d.getTime())) return undefined
  if (end && plain) d.setDate(d.getDate() + 1)
  return d.toISOString()
}

/** Local "YYYY-MM-DD HH:MM". */
export function when(ts: string): string {
  const d = new Date(ts)
  if (Number.isNaN(d.getTime())) return '????-??-?? ??:??'
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

export function terms(query: string | undefined): string[] {
  if (!query) return []
  const out: string[] = []
  for (const m of query.matchAll(/"([^"]+)"|(\S+)/g)) {
    const t = (m[1] ?? m[2] ?? '').toLowerCase().trim()
    if (t) out.push(t)
  }
  return out
}

function oneLine(s: string): string {
  return s.replace(/\s+/g, ' ').trim()
}

function snippet(text: string, ts: readonly string[], width = 240): string {
  const flat = oneLine(text)
  if (flat.length <= width) return flat
  const low = flat.toLowerCase()
  let pos = -1
  for (const t of ts) {
    pos = low.indexOf(t)
    if (pos >= 0) break
  }
  if (pos < 0) return flat.slice(0, width) + ' ...'
  const a = Math.max(0, pos - Math.floor(width / 3))
  return (a > 0 ? '... ' : '') + flat.slice(a, a + width) + (a + width < flat.length ? ' ...' : '')
}

function firstSentence(s: string, max = 200): string {
  const f = oneLine(s).split(/(?<=[.!?])\s/)[0] ?? ''
  return f.length > max ? f.slice(0, max) + ' ...' : f
}

const short = (session: string): string => session.slice(0, 8)

type Hit = { id: string; t: string; session: string; w: Who; x: string; reply?: string }

/** Answers one call of the tool. `thisSession` is the caller's session id. */
export async function recall(fs: RecallFs, dir: string, input: RecallInput, thisSession: string, status: string): Promise<string> {
  const m = await loadManifest(fs, dir)
  if (input.open) return openHit(fs, dir, m, input.open)
  const now = Date.now()
  const since = parseWhen(input.since, now)
  const until = parseWhen(input.until, now, true)
  if (input.since && !since) return `Could not read since="${input.since}". Use 3h, 10d, 3w, 2m or a date like 2026-11-20.`
  if (input.until && !until) return `Could not read until="${input.until}". Use 3h, 10d, 3w, 2m or a date like 2026-11-20.`
  const ts = terms(input.query)
  if (ts.length === 0 && !since && !until) return 'Give words to find, a time range (since/until), or both.'
  const whoSet: ReadonlySet<Who> = input.who === 'user' ? new Set(['u']) : input.who === 'assistant' ? new Set(['a', 't']) : new Set(['u', 'a', 't', 'n'])
  const parts = m.parts
    .filter(p => input.scope !== 'this' || p.session === thisSession)
    .filter(p => (!since || p.last >= since) && (!until || p.first < until))
    .sort((a, b) => (a.session < b.session ? -1 : a.session > b.session ? 1 : a.key - b.key))
  const hits: Hit[] = []
  for (const p of parts) {
    let text: string
    try {
      text = await fs.read(joinPath(dir, p.name))
    } catch {
      continue
    }
    const lines = text.split('\n')
    let lastUser: Hit | undefined
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] as string
      if (!line) continue
      if (ts.length > 0) {
        const low = line.toLowerCase()
        if (!ts.every(t => low.includes(t))) continue
      }
      let r: Rec
      try {
        r = JSON.parse(line) as Rec
      } catch {
        continue
      }
      if ((since && r.t < since) || (until && r.t >= until)) continue
      if (ts.length > 0) {
        const low = r.x.toLowerCase()
        if (!whoSet.has(r.w) || !ts.every(t => low.includes(t))) continue
        hits.push({ id: `${short(p.session)}.${p.key}.${i}`, t: r.t, session: p.session, w: r.w, x: r.x })
      } else if (r.w === 'u') {
        lastUser = { id: `${short(p.session)}.${p.key}.${i}`, t: r.t, session: p.session, w: r.w, x: r.x }
        hits.push(lastUser)
      } else if (r.w === 'a' && lastUser && lastUser.reply === undefined) {
        lastUser.reply = firstSentence(r.x)
      }
    }
  }
  hits.sort((a, b) => (a.t < b.t ? -1 : a.t > b.t ? 1 : 0))
  // A forked or branched session repeats its parent's messages: show each message once.
  const seen = new Set<string>()
  const unique = hits.filter(h => {
    const k = `${h.t}|${h.w}|${h.x.slice(0, 300)}`
    if (seen.has(k)) return false
    seen.add(k)
    return true
  })
  hits.length = 0
  hits.push(...unique)
  const limit = ts.length > 0 ? 30 : 60
  const shown = hits.slice(-limit)
  const what = ts.length > 0 ? `${hits.length} hit(s) for ${ts.map(t => `"${t}"`).join(' ')}` : `${hits.length} user message(s)`
  const range = [since ? `since ${when(since)}` : '', until ? `until ${when(until)}` : ''].filter(Boolean).join(' ')
  const out: string[] = [`${what}${range ? ` ${range}` : ''}${input.scope === 'this' ? ' in this session' : ''}, oldest first.`]
  if (hits.length > shown.length) out.push(`(${hits.length - shown.length} older ones left out: narrow with since/until)`)
  for (const h of shown) {
    const body = ts.length > 0 ? snippet(h.x, ts) : firstSentence(h.x, 240)
    out.push(`${h.id}  ${when(h.t)}  ${LABEL[h.w]}: ${body}`)
    if (h.reply !== undefined) out.push(`    assistant: ${h.reply}`)
  }
  const sessions = [...new Set(shown.map(h => h.session))]
  if (sessions.length > 0) {
    const titles = new Map(Object.values(m.files).map(f => [f.session, f.title ?? f.project]))
    out.push('', 'Sessions: ' + sessions.map(x => `${short(x)}${x === thisSession ? ' (this one)' : ''} = ${titles.get(x) ?? '?'}`).join('; '))
  }
  if (hits.length > 0) out.push('Read around a hit with open: "<id>".')
  if (status) out.push(status)
  return out.join('\n')
}

async function openHit(fs: RecallFs, dir: string, m: Manifest, id: string): Promise<string> {
  const mm = /^([0-9a-f-]{4,36})\.(\d+)\.(\d+)$/i.exec(id.trim())
  if (!mm) return `Not a hit id: "${id}". Ids look like df520316.3.42.`
  const [, sess, keyS, lineS] = mm as unknown as [string, string, string, string]
  const mine = m.parts.filter(p => p.session.startsWith(sess)).sort((a, b) => a.key - b.key)
  const all: { id: string; r: Rec }[] = []
  for (const p of mine) {
    let text: string
    try {
      text = await fs.read(joinPath(dir, p.name))
    } catch {
      continue
    }
    text.split('\n').forEach((line, i) => {
      if (!line) return
      try {
        all.push({ id: `${short(p.session)}.${p.key}.${i}`, r: JSON.parse(line) as Rec })
      } catch {
        // torn line
      }
    })
  }
  const at = all.findIndex(a => a.id === `${sess}.${keyS}.${lineS}`)
  if (at < 0) return `No message ${id} (the index may have been rebuilt). Search again to get a fresh id.`
  const out: string[] = []
  for (let i = Math.max(0, at - 8); i <= Math.min(all.length - 1, at + 8); i++) {
    const a = all[i] as { id: string; r: Rec }
    out.push(`${i === at ? '>>' : '  '} ${a.id}  ${when(a.r.t)}  ${LABEL[a.r.w]}:\n${capText(a.r.x, 2500)}\n`)
  }
  const f = Object.entries(m.files).find(([, v]) => v.session.startsWith(sess))
  if (f) out.push(`Full transcript, with complete tool output: ${f[0]}`)
  return out.join('\n')
}
