// "Where things stand": a short block at the end of the rebuilt history, built from facts only (the
// transcript and git), never by a model. It lists what was started in the background and has sent no
// completion notice, what is scheduled, what isn't committed in the repos the session edited files in,
// and what the last reply asked the user. A part that can't be known is left out, not guessed.

import { fmtTime, strip } from './text'
import type { Ev } from './transcript'

/** What the state block needs from a tool call, taken when the row is read (the raw text is dropped later). */
export type UseFacts = {
  bg?: boolean
  desc?: string
  /** First line of a shell command. */
  cmd?: string
  /** SendMessage: the agent or task it goes to. */
  to?: string
  /** TaskStop / KillShell: the task stopped. */
  taskId?: string
  /** Write / Edit / NotebookEdit: the file. */
  path?: string
  cron?: string
  prompt?: string
  recurring?: boolean
  questions?: string[]
  timeoutMs?: number
}

/** A background task or schedule a tool result reports. */
export type ResultFacts = {
  launch?: { kind: 'agent' | 'job' | 'workflow' | 'monitor'; id: string; desc?: string; out?: string; timeoutMs?: number }
  cron?: { id: string; oneShot: boolean; next?: string; expr?: string; prompt?: string }
  cronDeleted?: string
  stopped?: string
  answered?: boolean
  /** SendMessage started a finished agent again. */
  resumed?: string
}

/** A completion notice: the task ids it is about and the status it gives. */
export type NoteFacts = { ids: string[]; status: string }

export const STATE_TOOLS = new Set(['Agent', 'Task', 'Bash', 'PowerShell', 'Workflow', 'Monitor', 'CronCreate', 'CronDelete', 'TaskStop', 'KillShell', 'AskUserQuestion', 'SendMessage'])
const EDIT_FIELD: Record<string, string> = { Write: 'file_path', Edit: 'file_path', MultiEdit: 'file_path', NotebookEdit: 'notebook_path' }

const str = (v: unknown): string => (typeof v === 'string' ? v : '')
const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)
const truthy = (v: unknown): boolean => v === true || v === 'true' || v === 'True'

export function firstLine(s: string, n: number): string {
  const t = strip(s).split('\n')[0] ?? ''
  const l = strip(t)
  return l.length <= n ? l : l.slice(0, n - 3) + '...'
}

/** The facts of a tool call, or undefined when the state block has no use for it. */
export function useFacts(name: string, input: unknown): UseFacts | undefined {
  if (!isObj(input)) return undefined
  const f = EDIT_FIELD[name]
  if (f !== undefined) return str(input[f]) ? { path: str(input[f]) } : undefined
  if (!STATE_TOOLS.has(name)) return undefined
  const out: UseFacts = {}
  if (truthy(input.run_in_background)) out.bg = true
  if (str(input.description)) out.desc = firstLine(str(input.description), 160)
  if (name === 'Bash' || name === 'PowerShell' || name === 'Monitor') out.cmd = firstLine(str(input.command), 160)
  if (name === 'Agent' || name === 'Task') {
    if (!out.desc && str(input.prompt)) out.desc = firstLine(str(input.prompt), 100)
  }
  if (name === 'SendMessage') out.to = str(input.to) || str(input.recipient)
  if (name === 'TaskStop' || name === 'KillShell') out.taskId = str(input.task_id) || str(input.shell_id)
  if (name === 'CronCreate') {
    out.cron = str(input.cron)
    out.prompt = firstLine(str(input.prompt), 140)
    out.recurring = truthy(input.recurring)
  }
  if (name === 'Monitor' && !truthy(input.persistent)) {
    const t = Number(input.timeout_ms)
    if (Number.isFinite(t) && t > 0) out.timeoutMs = t
  }
  if (name === 'AskUserQuestion' && Array.isArray(input.questions)) {
    out.questions = input.questions.map(q => firstLine(isObj(q) ? str(q.question) : str(q), 200)).filter(Boolean).slice(0, 3)
  }
  return out
}

// Claude Code's own wording at the start of a result (a line start for shell jobs, which can follow
// some output), so text that only quotes it, such as a log a command prints, is not taken for a launch.
const AGENT_ID = /agentId:\s*([\w-]+)/
const AGENT_ASYNC = /^\s*Async agent launched/
const BG_ID = /(?:^|\n)Command (?:running in background with ID:\s*|did not complete within its \d+s timeout and was moved to the background \(ID:\s*|was moved to the background \(ID:\s*)([\w-]+)/
const OUT_FILE = /Output is being written to:\s*(\S+?\.output)/
const WORKFLOW = /^\s*Workflow launched in background\. Task ID:\s*([\w-]+)/
const WF_SUMMARY = /\nSummary:\s*([^\n]+)/
const MONITOR = /^\s*Monitor started \(task ([\w-]+)(?:, timeout (\d+)ms|, expires in (\d+)([smh]))?/
const CRON = /^\s*Scheduled (one-shot|recurring) task ([\w-]+) \([^)]*\)\.(?:\s*Next run:\s*([^.]+?)\.)?/
const CRON_DEL = /^\s*Cancelled job ([\w-]+)/
const STOPPED = /(?:Successfully stopped task|stopped task|killed shell)[:\s]*([\w-]+)/i
const NO_TASK = /No task found with ID:\s*([\w-]+)/

/** The facts of a tool result (with its call's facts), or undefined when there are none. */
export function resultFacts(name: string, text: string, isError: boolean, use: UseFacts | undefined): ResultFacts | undefined {
  if (name === 'AskUserQuestion') return { answered: true }
  if (!STATE_TOOLS.has(name)) return undefined
  const t = text.slice(0, 3000)
  if (isError) {
    // Stopping a task that isn't there: it is over.
    const m = (name === 'TaskStop' || name === 'KillShell') ? NO_TASK.exec(t) : null
    return m ? { stopped: m[1] as string } : undefined
  }
  if (name === 'Agent' || name === 'Task') {
    const m = AGENT_ID.exec(t)
    // A foreground agent's result can carry its id too: only an async launch is still running.
    if (m && AGENT_ASYNC.test(t)) return { launch: { kind: 'agent', id: m[1] as string, desc: use?.desc } }
    return undefined
  }
  if (name === 'Workflow') {
    const m = WORKFLOW.exec(t)
    if (!m) return undefined
    const sm = WF_SUMMARY.exec(t)
    return { launch: { kind: 'workflow', id: m[1] as string, desc: sm ? firstLine(sm[1] as string, 140) : use?.desc } }
  }
  if (name === 'Monitor') {
    const m = MONITOR.exec(t)
    if (!m) return undefined
    const unit = { s: 1000, m: 60_000, h: 3600_000 }[m[4] as 's' | 'm' | 'h'] ?? 0
    const tm = m[2] !== undefined ? Number(m[2]) : m[3] !== undefined ? Number(m[3]) * unit : use?.timeoutMs
    return { launch: { kind: 'monitor', id: m[1] as string, desc: use?.desc ?? use?.cmd, ...(tm ? { timeoutMs: tm } : {}) } }
  }
  if (name === 'Bash' || name === 'PowerShell') {
    const m = BG_ID.exec(t)
    if (!m) return undefined
    const o = OUT_FILE.exec(t)
    return { launch: { kind: 'job', id: m[1] as string, desc: use?.desc ?? use?.cmd, ...(o ? { out: o[1] as string } : {}) } }
  }
  if (name === 'CronCreate') {
    const m = CRON.exec(t)
    return m ? { cron: { id: m[2] as string, oneShot: m[1] === 'one-shot', ...(m[3] ? { next: strip(m[3]) } : {}), expr: use?.cron ?? '', prompt: use?.prompt ?? '' } } : undefined
  }
  if (name === 'CronDelete') {
    const m = CRON_DEL.exec(t)
    return m ? { cronDeleted: m[1] as string } : undefined
  }
  if (name === 'SendMessage') return use?.to && /Resuming agent/.test(t) ? { resumed: use.to } : undefined
  if (name === 'TaskStop' || name === 'KillShell') {
    if (!/stopped|killed/i.test(t)) return undefined
    const m = STOPPED.exec(t)
    return { stopped: use?.taskId || (m ? (m[1] as string) : '') }
  }
  return undefined
}

const NOTE_TAG = (k: string): RegExp => new RegExp(`<${k}>([\\s\\S]*?)</${k}>`)

/** The task ids and status of a task notification. */
export function noteFacts(text: string): NoteFacts | undefined {
  if (!text.includes('<task-notification>') && !/Task ids?:/.test(text)) return undefined
  const ids: string[] = []
  const id = NOTE_TAG('task-id').exec(text)
  if (id) ids.push(strip(id[1] as string))
  const list = /Task ids?:\s*([\w-]+(?:\s*,\s*[\w-]+)*)/.exec(text)
  if (list) for (const x of (list[1] as string).split(',')) if (strip(x)) ids.push(strip(x))
  if (ids.length === 0) return undefined
  const st = NOTE_TAG('status').exec(text)
  // An agent that stopped while its own background work goes on says 'completed', but it isn't done yet.
  if (/<summary>[^<]* is waiting on its own background work<\/summary>/.test(text)) return { ids: [...new Set(ids)], status: 'running' }
  return { ids: [...new Set(ids)], status: st ? strip(st[1] as string).toLowerCase() : 'completed' }
}

/** Ends seen anywhere in the transcript (a notice can land off the conversation's chain): task id -> time. */
export type DoneMap = Map<string, number>

/**
 * Other facts from the whole file: when it was compacted, the task_status rows Claude Code writes right
 * after a compaction (its own list of the tasks still running then), when a new Claude Code version
 * started writing (a restart), and the tool results that launch, schedule or stop something.
 */
export type TxMarks = { bounds: number[]; statuses: { id: string; status: string; ts: number }[]; restarts: number[]; results: Ev[] }
export const newMarks = (): TxMarks => ({ bounds: [], statuses: [], restarts: [], results: [] })

export function markDone(done: DoneMap, id: string, ts: number | undefined): void {
  if (!id) return
  const t = ts ?? 0
  if ((done.get(id) ?? -1) < t) done.set(id, t)
}

// ---------------------------------------------------------------------------------------------
// The state at a compaction

export type Running = { kind: 'agent' | 'job' | 'workflow' | 'monitor'; id: string; desc: string; since?: number; resumed?: number; out?: string; until?: number }
export type Sched = { id: string; cron: string; prompt: string; recurring: boolean; created?: number }
export type State = {
  now: number
  running: Running[]
  scheduled: Sched[]
  /** Files written or edited in the last day, newest first (for the git part). */
  edited: { path: string; ts?: number }[]
  /** The last reply's questions (no typed message after it), and an open question-tool call. */
  asked: string[]
}

/**
 * Launches with no sign of life for this long are left out: the session was most likely closed since
 * (a session can stay open for weeks with a server running, so this is only a backstop).
 */
export const STALE_MS = 7 * 24 * 3600 * 1000
/** Claude Code writes its task_status rows within this long after a compaction. */
const STATUS_AFTER_MS = 60_000
const EDIT_MS = 24 * 3600 * 1000
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** CronCreate's "Nov 4 5:02am" as a local time in the year of `ref`; undefined if it can't be read. */
export function cronNext(s: string, ref: number): number | undefined {
  const m = /^([A-Z][a-z]{2}) (\d{1,2}) (\d{1,2}):(\d{2})\s*([ap]m)/.exec(s)
  if (!m) return undefined
  const mon = MONTHS.indexOf(m[1] as string)
  if (mon < 0) return undefined
  const h = (Number(m[3]) % 12) + (m[5] === 'pm' ? 12 : 0)
  const y = new Date(ref).getFullYear()
  let t = new Date(y, mon, Number(m[2]), h, Number(m[4])).getTime()
  if (t < ref - 180 * 86400000) t = new Date(y + 1, mon, Number(m[2]), h, Number(m[4])).getTime()
  return t
}

/** Sentences ending in '?' in the last two paragraphs of a reply, outside code. */
export function questionsIn(text: string, max = 3): string[] {
  const t = text.replace(/```[\s\S]*?```/g, ' ').replace(/`[^`\n]*`/g, m => (m.includes('?') ? ' ' : m))
  const paras = t.split(/\n\s*\n/).map(p => strip(p)).filter(Boolean).slice(-2)
  const out: string[] = []
  for (const p of paras) {
    for (const line of p.split('\n')) {
      const l = strip(line.replace(/^[\s>*#\-\d.)]+/, ''))
      for (const m of l.matchAll(/[^.!?\n]*\?/g)) {
        const q = strip(m[0]).replace(/^[*_]+|[*_]+$/g, '')
        if (q.split(/\s+/).length >= 3) out.push(q)
      }
    }
  }
  return out.slice(-max)
}

/**
 * The state at a compaction. `events` is the conversation (all stretches, oldest first, the newest
 * messages included): it gives the edits, the questions and the messages sent to agents. Launches and
 * schedules come from `results`, the results of every row in the file (a launch whose row sits off the
 * conversation's chain still runs), or from the conversation's own results when that isn't given.
 * `done` holds the ends seen anywhere in the file; `now` is the compaction's time.
 */
export function liveState(events: readonly Ev[], done: DoneMap, now: number, marks: TxMarks = newMarks(), results?: readonly Ev[]): State {
  const launched = new Map<string, Running & { lastStart: number }>()
  const crons = new Map<string, Sched & { oneShot: boolean; next?: string }>()
  const edits = new Map<string, number | undefined>()
  const openAsk = new Map<string, string[]>()
  const sends: { to: string; ts: number }[] = []
  let lastUser = -1
  let lastAssistant = -1
  let lastToolUse = -1
  events.forEach((e, i) => {
    if (e.kind === 'user' && !e.queued) lastUser = i
    if (e.kind === 'assistant') lastAssistant = i
    if (e.kind === 'tool_result' && e.result?.answered && e.id !== undefined) openAsk.delete(e.id)
    if (e.kind !== 'tool_use') return
    lastToolUse = i
    const f = e.use
    if (f?.path) {
      const p = normPath(f.path)
      edits.delete(p)
      edits.set(p, e.ts)
    }
    if (e.tool === 'SendMessage' && f?.to && e.ts !== undefined) sends.push({ to: f.to, ts: e.ts })
    if (e.tool === 'AskUserQuestion' && e.id !== undefined && f?.questions) openAsk.set(e.id, f.questions)
  })
  // A compaction's kept messages come back as copies: each call's result counts once.
  const seen = new Set<string>()
  for (const e of results ?? events) {
    if (e.kind !== 'tool_result' || e.result === undefined) continue
    if (e.id !== undefined) {
      if (seen.has(e.id)) continue
      seen.add(e.id)
    }
    const r = e.result
    if (r.launch && !launched.has(r.launch.id)) {
      const l = r.launch
      launched.set(l.id, {
        kind: l.kind,
        id: l.id,
        desc: l.desc ?? '',
        since: e.ts,
        lastStart: e.ts ?? 0,
        ...(l.out ? { out: l.out } : {}),
        ...(l.timeoutMs && e.ts ? { until: e.ts + l.timeoutMs } : {}),
      })
    }
    if (r.resumed) {
      const t = launched.get(r.resumed)
      if (t !== undefined && e.ts !== undefined) {
        t.lastStart = Math.max(t.lastStart, e.ts)
        t.resumed = e.ts
      }
    }
    if (r.cron) crons.set(r.cron.id, { id: r.cron.id, cron: r.cron.expr ?? '', prompt: r.cron.prompt ?? '', recurring: !r.cron.oneShot, created: e.ts, oneShot: r.cron.oneShot, next: r.cron.next })
    if (r.cronDeleted) crons.delete(r.cronDeleted)
  }
  // A message to an agent that had finished starts it again ("If it finishes first, it is resumed").
  for (const x of sends) {
    const t = launched.get(x.to)
    if (t !== undefined && x.ts > t.lastStart) t.lastStart = x.ts
  }
  const running: Running[] = []
  for (const t of launched.values()) {
    const end = done.get(t.id)
    if (end !== undefined && end >= t.lastStart) continue
    if (t.until !== undefined && t.until < now) continue
    if (marks.restarts.some(r => r > t.lastStart && r <= now)) continue
    // Claude Code's own list after each later compaction: not on it, it was over; on it, it was alive.
    let alive = t.lastStart
    let isOver = false
    if (t.kind === 'agent' || t.kind === 'job') {
      for (const b of marks.bounds) {
        if (b <= t.lastStart || b > now) continue
        const listed = marks.statuses.filter(x => x.ts - b >= -5000 && x.ts - b <= STATUS_AFTER_MS)
        if (listed.some(x => x.id === t.id && x.status === 'running')) alive = Math.max(alive, b)
        else isOver = true
      }
    }
    if (isOver || now - alive >= STALE_MS) continue
    const { lastStart: _, ...rest } = t
    running.push(rest)
  }
  const scheduled: Sched[] = []
  for (const c of crons.values()) {
    if (c.oneShot) {
      const at = c.next !== undefined ? cronNext(c.next, c.created ?? now) : undefined
      if (at === undefined || at < now) continue
    }
    scheduled.push({ id: c.id, cron: c.cron, prompt: c.prompt, recurring: c.recurring, ...(c.created ? { created: c.created } : {}) })
  }
  const edited = [...edits.entries()].filter(([, ts]) => ts === undefined || now - ts < EDIT_MS).reverse().map(([path, ts]) => ({ path, ts }))
  const asked: string[] = []
  for (const qs of openAsk.values()) for (const q of qs) asked.push(`(question tool) ${q}`)
  // The last reply ended the turn (no tool call after it) and the user hasn't typed since.
  if (lastAssistant > lastUser && lastAssistant > lastToolUse) {
    const a = events[lastAssistant] as Ev
    for (const q of questionsIn(a.s4.replace(/^\n?### ASSISTANT:\n/, ''))) asked.push(q)
  }
  return { now, running, scheduled, edited, asked }
}

// ---------------------------------------------------------------------------------------------
// Git: what isn't committed in the repos the session edited files in

export type RepoStatus = { root: string; branch?: string; ahead?: number; mine: { path: string; isNew: boolean }[]; others: number }

const normPath = (p: string): string => {
  let s = p.trim().replace(/\\/g, '/')
  const m = /^\/([a-zA-Z])\/(.*)$/.exec(s)
  if (m) s = `${(m[1] as string).toUpperCase()}:/${m[2]}`
  if (/^[a-z]:\//.test(s)) s = s[0]?.toUpperCase() + s.slice(1)
  // scratch/../../dev/x is dev/x: without this the repo would be named by the long way round
  if (/(^|\/)\.{1,2}(\/|$)/.test(s)) {
    const lead = /^[A-Za-z]:\//.test(s) ? s.slice(0, 3) : s.startsWith('/') ? '/' : ''
    const out: string[] = []
    for (const seg of s.slice(lead.length).split('/')) {
      if (seg === '' || seg === '.') continue
      if (seg !== '..') out.push(seg)
      else if (out.length > 0 && out[out.length - 1] !== '..') out.pop()
      else if (lead === '') out.push('..')
    }
    s = lead + out.join('/')
  }
  return s.replace(/\/+$/, '')
}
const parentOf = (p: string): string | undefined => {
  const i = p.lastIndexOf('/')
  if (i <= 0) return undefined
  const d = p.slice(0, i)
  return /^[A-Za-z]:$/.test(d) ? undefined : d
}
const under = (p: string, root: string): boolean => {
  const a = p.toLowerCase()
  const b = root.toLowerCase()
  return a.startsWith(b + '/')
}

/** Repo roots of the edited files (newest edit first): the nearest folder holding .git. */
export async function repoRoots(edited: readonly { path: string }[], hasGit: (dir: string) => Promise<boolean>, max = 3): Promise<string[]> {
  const roots: string[] = []
  const seen = new Map<string, string | null>()
  for (const { path } of edited) {
    if (roots.length >= max) break
    let d = parentOf(normPath(path))
    const walked: string[] = []
    let found: string | null = null
    for (let k = 0; d !== undefined && k < 8; k++) {
      const known = seen.get(d)
      if (known !== undefined) {
        found = known
        break
      }
      walked.push(d)
      if (await hasGit(d)) {
        found = d
        break
      }
      d = parentOf(d)
    }
    for (const w of walked) seen.set(w, found)
    if (found !== null && !roots.some(r => r.toLowerCase() === (found as string).toLowerCase())) roots.push(found)
  }
  return roots
}

/** `git status --porcelain=v1 -b` output, split into the session's own files and a count of the rest. */
export function parseGitStatus(root: string, out: string, edited: readonly { path: string }[]): RepoStatus {
  const st: RepoStatus = { root, mine: [], others: 0 }
  const mineSet = new Map<string, string>()
  for (const { path } of edited) {
    const p = normPath(path)
    if (under(p, root)) mineSet.set(p.slice(root.length + 1).toLowerCase(), p.slice(root.length + 1))
  }
  for (const line of out.split('\n')) {
    if (!line.trim()) continue
    if (line.startsWith('## ')) {
      const h = line.slice(3)
      const b = /^(?:No commits yet on )?([^.\s]+(?:\.[^.\s]+)*?)(?:\.\.\.|\s|$)/.exec(h)
      if (b && !h.startsWith('HEAD (no branch)')) st.branch = b[1]
      const a = /\[ahead (\d+)/.exec(h)
      if (a) st.ahead = Number(a[1])
      continue
    }
    const code = line.slice(0, 2)
    let p = line.slice(3)
    if (p.includes(' -> ')) p = p.split(' -> ').pop() as string
    p = p.replace(/^"|"$/g, '')
    const isNew = code === '??' || code.includes('A')
    if (p.endsWith('/')) {
      // An untracked folder: the session's files inside it are new, the folder counts once otherwise.
      const pre = p.toLowerCase()
      const inside = [...mineSet.entries()].filter(([k]) => k.startsWith(pre))
      for (const [, own] of inside) st.mine.push({ path: own, isNew: true })
      if (inside.length === 0) st.others++
      continue
    }
    const own = mineSet.get(p.toLowerCase())
    if (own !== undefined) st.mine.push({ path: own, isNew })
    else st.others++
  }
  return st
}

// ---------------------------------------------------------------------------------------------
// Rendering

const KIND: Record<Running['kind'], string> = { agent: 'agent', job: 'shell job', workflow: 'workflow', monitor: 'monitor' }
const MAX_ITEMS = 10
const MAX_FILES = 8

export function renderState(st: State, repos: readonly RepoStatus[]): string {
  const out: string[] = []
  if (st.running.length > 0) {
    out.push('Started in the background, no completion notice seen yet:')
    const shown = st.running.slice(-MAX_ITEMS)
    if (st.running.length > shown.length) out.push(`- (${st.running.length - shown.length} older ones not listed)`)
    for (const t of shown) {
      const extra = [t.since ? `started ${fmtTime(t.since)}` : '', t.resumed ? `resumed ${fmtTime(t.resumed)}` : '', t.until ? `times out ${fmtTime(t.until)}` : '', t.out ? `output ${t.out}` : '']
      out.push(`- ${KIND[t.kind]} "${t.desc || '(no description)'}" (id ${t.id})${extra.filter(Boolean).length ? ', ' + extra.filter(Boolean).join(', ') : ''}`)
    }
  }
  if (st.scheduled.length > 0) {
    out.push('Scheduled and not cancelled (session-only, gone if Claude Code was closed since):')
    for (const c of st.scheduled.slice(-MAX_ITEMS)) {
      out.push(`- ${c.recurring ? 'recurring' : 'one-shot'} "${c.cron}" (job ${c.id})${c.created ? `, created ${fmtTime(c.created)}` : ''}: ${c.prompt}`)
    }
  }
  if (repos.length > 0) {
    out.push('Not committed (git status at this compaction):')
    for (const r of repos) {
      const head = `- ${r.root}${r.branch ? ` (branch ${r.branch})` : ''}`
      const parts: string[] = []
      if (r.mine.length > 0) {
        const files = r.mine.slice(0, MAX_FILES).map(f => f.path + (f.isNew ? ' (new)' : '')).join(', ')
        parts.push(`changed by this session: ${files}${r.mine.length > MAX_FILES ? ` and ${r.mine.length - MAX_FILES} more` : ''}`)
      }
      if (r.others > 0) parts.push(`${r.others} other change${r.others === 1 ? '' : 's'}`)
      if (parts.length === 0) parts.push('nothing uncommitted')
      if (r.ahead) parts.push(`${r.ahead} commit${r.ahead === 1 ? '' : 's'} not pushed`)
      out.push(`${head}: ${parts.join('; ')}`)
    }
  }
  if (st.asked.length > 0) {
    out.push('Asked the user in the last reply, no answer yet:')
    for (const q of st.asked) out.push(`- ${q}`)
  }
  if (out.length === 0) return ''
  return [`=== WHERE THINGS STAND (${fmtTime(st.now)}, from the transcript and git, no model) ===`, ...out].join('\n')
}
