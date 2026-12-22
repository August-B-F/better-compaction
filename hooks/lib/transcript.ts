// Reads a Claude Code session transcript (JSONL) into the event stream the benchmark used
// (ctxlib.row_events), split into stretches at compaction boundaries.
//
// - Rows are read in file order; the conversation is the parent chain from the newest row back,
//   crossing each compact_boundary through its logicalParentUuid (so a rewind's abandoned branch
//   is left out).
// - A stretch is the part between two compactions. After a boundary come the compaction's own
//   rows (the built-in summary or this plugin's history message: skipped), then copies of the
//   messages the compaction kept word for word. As in the benchmark, those copies start the next
//   stretch and the originals are removed from the end of the previous one.
// - Each event is rendered once, at parse time, in both forms the layout needs (cleaned S4 line and
//   the raw form the summariser reads), so the raw text can be dropped once a block is summarised.

import { capText, fullInput, parseTs, shortInput, strip, stubFirstLast, userShown } from './text'
import { hashText } from './hash'
import { markDone, noteFacts, resultFacts, useFacts, type DoneMap, type NoteFacts, type ResultFacts, type UseFacts, newMarks, type TxMarks } from './state'

/** The first line of every history message this plugin builds; rows that start with it are skipped. */
export const MARKER = '[[compacted-history:v1]]'
const MARKER_PREFIX = '[[compacted-history:'

const SKIP_PREFIXES = ['<local-command', '<system-reminder>', 'Caveat:', '[Request interrupted']
const COMMAND_PREFIXES = ['<command-name>', '<command-message>']

export type EventKind = 'user' | 'assistant' | 'tool_use' | 'tool_result' | 'notification' | 'command'

export type Ev = {
  kind: EventKind
  /** Uuid of the transcript row the event came from. */
  uuid: string
  queued?: boolean
  /** Cleaned (S4) rendering: user and assistant text verbatim, tool input on one line, result as a stub. */
  s4: string
  /** Raw rendering for the summariser (ctxlib.render_raw); null once no longer needed. */
  raw: string | null
  rawLen: number
  /** Hash of the raw text, worked out when first needed (see rawHashOf). */
  rawHash?: string
  /** "USER (verbatim): ..." line for the heavy and one-line tiers (user events only). */
  uv?: string
  /** Identity used to match the copies a compaction keeps against their originals. */
  fp: string
  /** Tool name (tool_use events). */
  tool?: string
  /** What a tool call touched: a file path, a command's first line, a URL or a pattern. */
  touch?: string
  /** When the row was written (ms). */
  ts?: number
  /** tool_use / tool_result: the tool call's id. */
  id?: string
  /** What the state block needs from a tool call, a tool result or a notice (state.ts). */
  use?: UseFacts
  result?: ResultFacts
  note?: NoteFacts
}

export type Row = {
  uuid: string
  parent?: string
  logicalParent?: string
  isBoundary: boolean
  events: Ev[]
}

type Json = Record<string, unknown>

const isObj = (v: unknown): v is Json => v !== null && typeof v === 'object' && !Array.isArray(v)
const s = (v: unknown): string => (typeof v === 'string' ? v : '')

function blocksText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const out: string[] = []
  for (const b of content) {
    if (isObj(b) && b.type === 'text') out.push(s(b.text))
    else if (typeof b === 'string') out.push(b)
  }
  return out.join('\n')
}

function toolResultText(content: unknown): [string, number] {
  if (typeof content === 'string') return [content, 0]
  const texts: string[] = []
  let nimg = 0
  if (Array.isArray(content)) {
    for (const x of content) {
      if (!isObj(x)) continue
      if (x.type === 'image') nimg++
      else if (x.type === 'text') texts.push(s(x.text))
      else if (x.type === 'tool_reference') texts.push(`[tool reference: ${s(x.tool_name)}]`)
    }
  }
  return [texts.join('\n'), nimg]
}

function fingerprint(kind: EventKind, id: string, text: string): string {
  return `${kind}\u0000${id}\u0000${id ? '' : hashText(strip(text))}`
}

function makeEvent(kind: EventKind, uuid: string, raw: string, s4: string, fp: string, extra?: Partial<Ev>): Ev {
  return { kind, uuid, s4, raw, rawLen: raw.length, fp, ...extra }
}

/**
 * The raw text's hash, worked out on first use (hashing every event of a long session up front is
 * slow in the hook runtime). An event whose raw text was dropped unhashed gets a stand-in that
 * matches no cache entry.
 */
export function rawHashOf(e: Ev): string {
  if (e.rawHash === undefined) e.rawHash = e.raw !== null ? hashText(e.raw) : `gone:${e.uuid}:${e.rawLen}`
  return e.rawHash
}

const imgNote = (n: number): string => (n ? `\n[${n} image(s) attached]` : '')

/**
 * A typed user message. The cleaned log keeps it whole. The copy in front of a summary (uv) keeps
 * everything typed and shortens only long pasted text (text.ts userShown). The summariser's raw copy
 * is capped as before.
 */
export function userEvent(uuid: string, text: string, nImages: number, queued: boolean): Ev {
  const q = queued ? ' (sent while you were working)' : ''
  const shown = userShown(text)
  return makeEvent('user', uuid, `\n### USER${q}:\n` + capText(text, 20000) + imgNote(nImages), `\n### USER${q}:\n` + text + imgNote(nImages),
    fingerprint('user', '', text), {
      queued,
      uv: `USER${queued ? ' (while agent worked)' : ''} (verbatim): ` + shown + (nImages ? ` [${nImages} image(s)]` : ''),
    })
}

export function assistantEvent(uuid: string, text: string): Ev {
  return makeEvent('assistant', uuid, '\n### ASSISTANT:\n' + text, '\n### ASSISTANT:\n' + text, fingerprint('assistant', '', text))
}

/** What a tool call touched, for the script summariser's tools line. */
export function toolTouch(name: string, input: unknown): string | undefined {
  if (!isObj(input)) return undefined
  const first = (v: unknown, n: number): string | undefined => {
    const t = strip(s(v).split('\n')[0] ?? '')
    return t ? (t.length > n ? t.slice(0, n) + '...' : t) : undefined
  }
  if (name === 'Bash' || name === 'PowerShell') return first(input.command, 80)
  if (s(input.file_path)) return s(input.file_path)
  if (s(input.notebook_path)) return s(input.notebook_path)
  if (name === 'WebFetch') return first(input.url, 120)
  if (name === 'WebSearch') return first(input.query, 80)
  if (name === 'Grep' || name === 'Glob') return first(input.pattern, 80)
  return undefined
}

export function toolUseEvent(uuid: string, id: string, name: string, input: unknown): Ev {
  const use = useFacts(name, input)
  return makeEvent('tool_use', uuid, `\n[tool call ${name}] ` + fullInput(name, input, 6000), `[tool ${name}] ` + shortInput(name, input, 300),
    fingerprint('tool_use', id, ''), { tool: name, touch: toolTouch(name, input), id, ...(use ? { use } : {}) })
}

/** `use`: the facts of the call this result answers (state.ts), when known. */
export function toolResultEvent(uuid: string, id: string, name: string, text: string, isError: boolean, nImages: number, use?: UseFacts): Ev {
  const tag = isError ? 'ERROR ' : ''
  const im = nImages ? ` [+${nImages} image(s)]` : ''
  const result = resultFacts(name, text, isError, use)
  return makeEvent('tool_result', uuid, `[${tag}result ${name}${im}]\n` + capText(text, 12000), stubFirstLast(name, text, isError, nImages),
    fingerprint('tool_result', id, ''), { id, ...(result ? { result } : {}) })
}

export function notificationEvent(uuid: string, text: string): Ev {
  const note = noteFacts(text)
  return makeEvent('notification', uuid, '\n[background task notification]\n' + capText(text, 4000),
    '[background task notification] ' + capText(text, 600), fingerprint('notification', '', text), note ? { note } : undefined)
}

export function commandEvent(uuid: string, text: string): Ev {
  return makeEvent('command', uuid, '\n[user ran a slash command] ' + capText(text, 500), '[user ran a slash command] ' + capText(text, 200),
    fingerprint('command', '', text))
}

/** A typed user text row: which event it is, if any (ctxlib.row_events for user text). */
function userTextEvent(uuid: string, txt: string, nImages: number): Ev | undefined {
  if (!txt && !nImages) return undefined
  if (txt.startsWith(MARKER_PREFIX)) return undefined
  if (txt.startsWith('<task-notification>')) return notificationEvent(uuid, txt)
  if (COMMAND_PREFIXES.some(p => txt.startsWith(p))) return commandEvent(uuid, txt)
  if (SKIP_PREFIXES.some(p => txt.startsWith(p))) return undefined
  return userEvent(uuid, txt, nImages, false)
}

/**
 * Events of one transcript row (ctxlib.row_events). `names` maps tool_use ids to tool names; `uses`
 * (optional) to the facts of those calls, for their results. Every event gets the row's time.
 */
export function rowEvents(d: Json, names: Map<string, string>, uses?: Map<string, UseFacts>): Ev[] {
  const ev = rowEventsAt(d, names, uses)
  const ts = parseTs(d.timestamp)
  if (ts !== undefined) for (const e of ev) e.ts = ts
  return ev
}

function rowEventsAt(d: Json, names: Map<string, string>, uses?: Map<string, UseFacts>): Ev[] {
  const ev: Ev[] = []
  const uuid = s(d.uuid)
  const t = d.type
  const msg = isObj(d.message) ? d.message : {}
  if (t === 'assistant') {
    const content = Array.isArray(msg.content) ? msg.content : []
    for (const b of content) {
      if (!isObj(b)) continue
      if (b.type === 'text' && strip(s(b.text))) ev.push(assistantEvent(uuid, s(b.text)))
      else if (b.type === 'tool_use') {
        const id = s(b.id)
        const name = s(b.name) || '?'
        names.set(id, name)
        const e = toolUseEvent(uuid, id, name, b.input)
        if (e.use && uses) uses.set(id, e.use)
        ev.push(e)
      }
    }
  } else if (t === 'user') {
    if (d.isCompactSummary) return ev
    const c = msg.content
    if (Array.isArray(c) && c.some(b => isObj(b) && b.type === 'tool_result')) {
      for (const b of c) {
        if (!isObj(b) || b.type !== 'tool_result') continue
        const [txt, nimg] = toolResultText(b.content)
        const id = s(b.tool_use_id)
        ev.push(toolResultEvent(uuid, id, names.get(id) ?? '?', txt, Boolean(b.is_error), nimg, uses?.get(id)))
      }
      return ev
    }
    if (d.isMeta) return ev
    const txt = strip(blocksText(c))
    const nimg = Array.isArray(c) ? c.filter(b => isObj(b) && b.type === 'image').length : 0
    const e = userTextEvent(uuid, txt, nimg)
    if (e) ev.push(e)
  } else if (t === 'attachment') {
    const a = isObj(d.attachment) ? d.attachment : {}
    if (a.type === 'queued_command') {
      const origin = isObj(a.origin) ? a.origin.kind : undefined
      const p = a.prompt
      const txt = strip(typeof p === 'string' ? p : blocksText(p))
      if (!txt || txt.startsWith(MARKER_PREFIX)) return ev
      ev.push(origin === 'human' ? userEvent(uuid, txt, 0, true) : notificationEvent(uuid, txt))
    }
  }
  return ev
}

const WANTED = new Set(['user', 'assistant', 'attachment', 'system'])

/** A notice or status that says the task is over (not a progress or monitor event). */
function isEnd(status: string): boolean {
  return status !== '' && !['running', 'progress', 'started', 'event', 'pending', 'in_progress'].includes(status.toLowerCase())
}

/**
 * Incremental transcript state: feed it text as the file grows. Only rows of the four kinds the
 * conversation is made of are parsed; request records and other bookkeeping lines are skipped
 * without parsing.
 */
export class Transcript {
  rows = new Map<string, Row>()
  last: string | undefined
  names = new Map<string, string>()
  /** Facts of the tool calls the state block cares about, by tool_use id. */
  uses = new Map<string, UseFacts>()
  /** Ends of background tasks seen anywhere in the file (a notice can land off the chain): id -> time. */
  done: DoneMap = new Map()
  /** What else the state block reads: compaction times, Claude Code's task_status rows, restarts. */
  marks: TxMarks = newMarks()
  private version = ''
  private leftover = ''
  parsedLines = 0
  badLines = 0

  /** Feed the next piece of the file's text. A trailing partial line waits for the next feed. */
  feed(text: string, isFinal = false): void {
    const buf = this.leftover + text
    const lines = buf.split('\n')
    this.leftover = isFinal ? '' : (lines.pop() ?? '')
    for (const line of lines) this.line(line)
    if (isFinal && this.leftover) this.line(this.leftover)
  }

  private line(line: string): void {
    if (line.length < 2 || line.charCodeAt(0) !== 123) return
    if (line.startsWith('{"type":"')) {
      const end = line.indexOf('"', 9)
      const type = line.slice(9, end)
      if (type === 'queue-operation' && line.includes('task-notification')) this.queuedNotice(line)
      if (!WANTED.has(type)) return
    }
    let d: unknown
    try {
      d = JSON.parse(line)
    } catch {
      this.badLines++
      return
    }
    if (!isObj(d) || d.isSidechain === true || !WANTED.has(s(d.type))) return
    const uuid = s(d.uuid)
    if (!uuid) return
    this.parsedLines++
    const isBoundary = d.type === 'system' && d.subtype === 'compact_boundary'
    const row: Row = {
      uuid,
      parent: s(d.parentUuid) || undefined,
      logicalParent: s(d.logicalParentUuid) || undefined,
      isBoundary,
      events: isBoundary ? [] : rowEvents(d, this.names, this.uses),
    }
    this.rows.set(uuid, row)
    this.last = uuid
    this.noteEnds(d, row.events)
    // Every launch and schedule in the file, on the conversation's chain or not (the result of one of
    // several parallel tool calls sits off it, as does a rewound branch; the task runs all the same).
    for (const e of row.events) if (e.kind === 'tool_result' && e.result !== undefined && !e.result.answered) this.marks.results.push(e)
    const ts = parseTs(d.timestamp)
    if (isBoundary && ts !== undefined) this.marks.bounds.push(ts)
    // Rows from a new Claude Code version mean a new process: background tasks of the old one are gone.
    const v = s(d.version)
    if (v) {
      if (this.version && v !== this.version && ts !== undefined) this.marks.restarts.push(ts)
      this.version = v
    }
  }



  /** Records the ends a row reports: notices, stopped tasks, task_status attachments. */
  private noteEnds(d: Json, events: readonly Ev[]): void {
    const ts = parseTs(d.timestamp)
    for (const e of events) {
      if (e.note && isEnd(e.note.status)) for (const id of e.note.ids) markDone(this.done, id, ts)
      if (e.result?.stopped) markDone(this.done, e.result.stopped, ts)
    }
    if (d.type === 'attachment' && isObj(d.attachment) && d.attachment.type === 'task_status') {
      const a = d.attachment
      if (isEnd(s(a.status))) markDone(this.done, s(a.taskId), ts)
      if (ts !== undefined && s(a.taskId)) this.marks.statuses.push({ id: s(a.taskId), status: s(a.status).toLowerCase(), ts })
    }
  }

  /** A notice queued while a turn or a compaction ran: its row may never join the chain. */
  private queuedNotice(line: string): void {
    let d: unknown
    try {
      d = JSON.parse(line)
    } catch {
      return
    }
    if (!isObj(d) || typeof d.content !== 'string') return
    const n = noteFacts(d.content)
    if (n && isEnd(n.status)) for (const id of n.ids) markDone(this.done, id, parseTs(d.timestamp))
  }

  /** The conversation's rows oldest first: the parent chain from the newest row. */
  chain(): Row[] {
    const out: Row[] = []
    const seen = new Set<string>()
    let cur = this.last
    while (cur !== undefined && !seen.has(cur)) {
      const r = this.rows.get(cur)
      if (r === undefined) break
      seen.add(cur)
      out.push(r)
      cur = r.isBoundary ? (r.logicalParent ?? r.parent) : r.parent
    }
    return out.reverse()
  }
}

export type Stretches = {
  /** Events per stretch, oldest stretch first; the last one is the stretch now being compacted. */
  stretches: Ev[][]
  /** For each row uuid of the last stretch: the index of its first event (or of the next event). */
  rowStart: Map<string, number>
  /** How many copied events were removed from the end of each earlier stretch. */
  copiesMatched: number[]
}

/**
 * How many events at the start of `cur` are copies of events at the end of `prev`, allowing a few
 * trailing slash-command events in `prev` after them (a /compact line written before the boundary).
 */
export function matchCopiedTail(prev: readonly Ev[], cur: readonly Ev[]): { k: number; skip: number } {
  const first = cur[0]
  if (first === undefined) return { k: 0, skip: 0 }
  for (let skip = 0; skip <= 3 && skip <= prev.length; skip++) {
    if (skip > 0 && prev[prev.length - skip]?.kind !== 'command') break
    const end = prev.length - skip
    const maxK = Math.min(end, cur.length, 400)
    for (let k = maxK; k >= 1; k--) {
      if (prev[end - k]?.fp !== first.fp) continue
      let ok = true
      for (let i = 1; i < k; i++) {
        if (prev[end - k + i]?.fp !== cur[i]?.fp) {
          ok = false
          break
        }
      }
      if (ok) return { k, skip }
    }
  }
  return { k: 0, skip: 0 }
}

/** Splits the chain into stretches and removes the originals of each compaction's copied tail. */
export function buildStretches(chain: readonly Row[]): Stretches {
  const stretches: Ev[][] = [[]]
  let rowStart = new Map<string, number>()
  for (const r of chain) {
    if (r.isBoundary) {
      stretches.push([])
      rowStart = new Map()
      continue
    }
    const cur = stretches[stretches.length - 1] as Ev[]
    rowStart.set(r.uuid, cur.length)
    for (const e of r.events) cur.push(e)
  }
  const copiesMatched: number[] = []
  for (let i = 1; i < stretches.length; i++) {
    const prev = stretches[i - 1] as Ev[]
    const { k, skip } = matchCopiedTail(prev, stretches[i] as Ev[])
    if (k > 0) prev.splice(prev.length - skip - k, k)
    copiesMatched.push(k)
  }
  return { stretches, rowStart, copiesMatched }
}

/** Fingerprints of a message as `session.compact` hands it over, in event order. */
export function messageFingerprints(m: {
  role: string
  text: string
  toolUses: readonly { tool_use_id: string }[]
  toolResults?: readonly { tool_use_id: string }[]
}): string[] {
  if (m.role === 'assistant') {
    const out: string[] = []
    if (strip(m.text)) out.push(fingerprint('assistant', '', m.text))
    for (const u of m.toolUses) out.push(fingerprint('tool_use', u.tool_use_id, ''))
    return out
  }
  if (m.toolResults !== undefined && m.toolResults.length > 0) return m.toolResults.map(r => fingerprint('tool_result', r.tool_use_id, ''))
  const e = userTextEvent('', strip(m.text), 0)
  return e ? [e.fp] : []
}
