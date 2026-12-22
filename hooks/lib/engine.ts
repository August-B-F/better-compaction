// The compaction engine: keeps a parsed copy of the session transcript, prepares tier summaries
// in the background, and at a compaction swaps Claude Code's summary message for the rebuilt
// history. Every failure ends in Claude Code's own compaction result, untouched.

import type { EngineInterface, SessionCompactInput, SessionCompacted, SessionCompactResult, SessionMessage } from 'claude-code'
import { blockHashOf, blockRaw, LIGHT_HEAVY_FROM, makeBlocks, PROMPT_VERSION, type Block } from './blocks'
import { cacheGet, cachePut, cacheTouch, cleanup, joinPath, newCache, type CacheState } from './cache'
import { SUMMARY_EFFORT, SUMMARY_MODEL, type Config } from './config'
import { hashText } from './hash'
import { fitLayout, guessSizes, HDR_TIERS, renderLayout, tierCounts, type Floor, type LayoutBlock } from './layout'
import { logWrite, newLog, setLogTarget, type LogState } from './log'
import { cleanFloorLine, FLOOR_SYS, FLOOR_VERSION, floorInput, scriptFloorLine } from './floor'
import { newStats, pool, scriptTiers, summarizeWithModel, type CompleteFn, type SumStats, type Tiers } from './summaries'
import { buildStretches, MARKER, messageFingerprints, Transcript, type Ev } from './transcript'
import { liveState, parseGitStatus, renderState, repoRoots, type RepoStatus, type State } from './state'
import { utcOffset } from './text'

const CHUNK = 4 * 1024 * 1024
const MAX_FAILS = 3
const MIN_LAYOUT_TOKENS = 8000

export class Fallback extends Error {
  constructor(readonly reason: string, detail?: string) {
    super(detail ? `${reason}: ${detail}` : reason)
  }
}

type Tx = { path: string; offset: number; t: Transcript; pending: Uint8Array }

export type Sess = {
  cfg: Config
  isSetUp: boolean
  root: string | undefined
  sessionId: string
  cache: CacheState
  log: LogState
  tx: Tx | undefined
  txChain: Promise<unknown>
  fails: Map<string, number>
  standIns: Map<string, Tiers>
  /** Tiers a model wrote for a block whose other tiers are still missing (time ran out); reused on the next try. */
  partial: Map<string, Partial<Tiers>>
  prep: { isRunning: boolean; lastStart: number }
  idle: { isRunning: boolean }
  nb: { lastAt: number; lastTokens: number }
  /** Skip mode: the history built before Claude Code ran over the tail, for the .catch handler. */
  pendingSkip: PendingSkip | undefined
  /** The rebuilt history waiting to go into Claude Code's summary row as it is stored (see summaryRow). */
  swap: Swap | undefined
  /** What a compaction showed as script text, for the model to write in the background right after it. */
  catchUp: CatchUp
  /** The plugin's version (from its plugin.json), for the log; and whether a newer one replaced it on disk. */
  version: string
  stale: { isChecked: boolean; isWarned: boolean }
  /** When this plugin last asked for /compact itself (natural break where it can't compact directly). */
  ownCompactAt: number
  /** $.session.compact refused for good in this session (headless or SDK, like the VS Code extension). */
  noDirectCompact: string | undefined
  /** Folders known to hold (or not hold) a .git entry. */
  gitDirs: Map<string, boolean>
  /** The plugin's own folder (CLAUDE_PLUGIN_ROOT). */
  pluginRoot: string | undefined
}

/** Blocks (by cache key) and floor lines (cache key -> model input) still to be written by the model. */
export type CatchUp = { blocks: Map<string, Block>; floors: Map<string, string> }

const newCatchUp = (): CatchUp => ({ blocks: new Map(), floors: new Map() })

export type Swap = { from: string; to: string; at: number }

export type PendingSkip = { text: string; tail: SessionMessage[]; tokensBefore: number | undefined; info: Record<string, unknown>; t0: number }

export function newSess(cfg: Config): Sess {
  return {
    cfg,
    isSetUp: false,
    root: undefined,
    sessionId: 'unknown',
    cache: newCache(undefined),
    log: newLog(),
    tx: undefined,
    txChain: Promise.resolve(),
    fails: new Map(),
    standIns: new Map(),
    partial: new Map(),
    prep: { isRunning: false, lastStart: 0 },
    idle: { isRunning: false },
    nb: { lastAt: 0, lastTokens: 0 },
    pendingSkip: undefined,
    swap: undefined,
    catchUp: newCatchUp(),
    version: 'unknown',
    stale: { isChecked: false, isWarned: false },
    ownCompactAt: 0,
    noDirectCompact: undefined,
    gitDirs: new Map(),
    pluginRoot: undefined,
  }
}

const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err)).slice(0, 300)

/** Finds the data folder (or the configured cache folder) and points the cache and log at it. */
export async function setUp($: EngineInterface, s: Sess): Promise<void> {
  if (s.isSetUp) return
  s.isSetUp = true
  try {
    s.sessionId = await $.session.id()
  } catch {
    // keep 'unknown'
  }
  let root: string | undefined = s.cfg.cacheDir || undefined
  let env: Record<string, string> = {}
  try {
    env = await $.process.hookEnv()
  } catch {
    env = {}
  }
  if (root === undefined) root = env.CLAUDE_PLUGIN_DATA || undefined
  s.root = root
  s.cache = newCache(root)
  setLogTarget(s.log, root, s.sessionId)
  if (env.CLAUDE_PLUGIN_ROOT) {
    s.pluginRoot = env.CLAUDE_PLUGIN_ROOT
    try {
      const pj = JSON.parse(await $.fs.read(joinPath(s.pluginRoot, '.claude-plugin', 'plugin.json'))) as { version?: unknown }
      if (typeof pj.version === 'string') s.version = pj.version
    } catch {
      // keep 'unknown'
    }
  }
}

/**
 * A running session keeps the plugin version it started with. When Claude Code has installed a newer
 * one since, it marks the old folder (.orphaned_at): say so once, so an update doesn't look like it
 * changed nothing.
 */
export async function checkStale($: EngineInterface, s: Sess): Promise<void> {
  if (s.stale.isWarned || s.pluginRoot === undefined) return
  try {
    await $.fs.stat(joinPath(s.pluginRoot, '.orphaned_at'))
  } catch {
    return
  }
  s.stale.isWarned = true
  await log($, s, { event: 'stale-version', version: s.version })
  $.ui.toast(`better-compaction was updated, but this session still runs ${s.version}. Restart the session to use the new version.`)
}

export function log($: EngineInterface, s: Sess, row: Record<string, unknown>): Promise<void> {
  return logWrite($, s.log, { ...row, version: s.version })
}

/** Daily cleanup of files past the retention time. */
export async function maybeCleanup($: EngineInterface, s: Sess): Promise<void> {
  if (s.root === undefined) return
  const now = Date.now()
  const last = await $.store.get('lastCleanup')
  if (typeof last === 'number' && now - last < 86400000) return
  await $.store.set('lastCleanup', now)
  const removed = await cleanup($, s.root, s.cfg.retentionDays, now)
  await log($, s, { event: 'cleanup', removed })
}

function b64ToBytes(b64: string): Uint8Array {
  const f = (Uint8Array as unknown as { fromBase64?: (s: string) => Uint8Array }).fromBase64
  if (f) return f(b64)
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

/**
 * Reads what was added to the transcript since the last call. Calls are serialised. Bytes are
 * decoded up to the last newline only, so a character split between two reads is never cut.
 */
export function refreshTranscript($: EngineInterface, s: Sess): Promise<void> {
  const run = async (): Promise<void> => {
    const path = (await $.session.info()).transcriptPath
    if (!path) throw new Fallback('no-transcript-path')
    if (s.tx === undefined || s.tx.path !== path) s.tx = { path, offset: 0, t: new Transcript(), pending: new Uint8Array(0) }
    const tx = s.tx
    const { size } = await $.fs.stat(path)
    if (size < tx.offset) {
      // The file was replaced: start over.
      s.tx = { path, offset: 0, t: new Transcript(), pending: new Uint8Array(0) }
      return run()
    }
    const dec = new TextDecoder()
    while (tx.offset < size) {
      const length = Math.min(CHUNK, size - tx.offset)
      const got = await $.fs.read(path, { as: 'bytes', offset: tx.offset, length })
      const bytes = b64ToBytes(got.base64)
      if (bytes.length === 0) break
      tx.offset += bytes.length
      let buf = bytes
      if (tx.pending.length > 0) {
        buf = new Uint8Array(tx.pending.length + bytes.length)
        buf.set(tx.pending)
        buf.set(bytes, tx.pending.length)
      }
      const nl = buf.lastIndexOf(10)
      if (nl === -1) {
        tx.pending = buf
        continue
      }
      tx.pending = buf.slice(nl + 1)
      tx.t.feed(dec.decode(buf.subarray(0, nl + 1)))
    }
  }
  const p = s.txChain.then(run, run)
  s.txChain = p.catch(() => undefined)
  return p
}

export function keyOf(s: Sess, b: Block, version = PROMPT_VERSION): string {
  return hashText(`${s.cfg.summarizer}|${version}|${blockHashOf(b)}`)
}

/**
 * A block summarised under an older prompt version whose light and heavy texts still hold: those
 * become known tiers, so only the line is asked for again.
 */
async function seedFromOld($: EngineInterface, s: Sess, b: Block, k: string, now: number): Promise<void> {
  if (s.partial.has(k)) return
  for (const v of LIGHT_HEAVY_FROM) {
    const old = await cacheGet($, s.cache, keyOf(s, b, v), now)
    if (old !== undefined) {
      s.partial.set(k, { light: old.light, heavy: old.heavy })
      return
    }
  }
}

/** The live session's blocks (the newest one still open). */
export function liveBlocks(s: Sess): Block[] {
  if (s.tx === undefined) return []
  const { stretches } = buildStretches(s.tx.t.chain())
  return makeBlocks(stretches, true)
}

/** Blocks that could ever show in a layout of this budget (all one-line, newest first, until full). */
export function withinHorizon(s: Sess, blocks: readonly Block[], slack = 1.15): Block[] {
  const limit = s.cfg.budgetTokens * s.cfg.charsPerToken * slack
  let cum = 0
  const out: Block[] = []
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i] as Block
    cum += 40 + (b.uv ? b.uv.length + 1 : 0) + 170
    if (cum > limit) break
    out.push(b)
  }
  return out.reverse()
}

export type Level = { tokens: number; threshold: number | undefined; window: number; isAuto: boolean }

export async function contextLevel($: EngineInterface): Promise<Level> {
  const u = await $.session.usage({ breakdown: 'summary' })
  const bd = u.context.breakdown
  return {
    tokens: u.context.tokens ?? bd?.totalTokens ?? 0,
    threshold: bd?.autoCompactThreshold,
    window: bd?.rawMaxTokens ?? u.context.window,
    isAuto: bd?.isAutoCompactEnabled ?? false,
  }
}

function addStats(a: SumStats, b: SumStats): void {
  a.calls += b.calls
  a.failedCalls += b.failedCalls
  a.inputTokens += b.inputTokens
  a.outputTokens += b.outputTokens
  a.cacheReadTokens += b.cacheReadTokens
  a.cacheWriteTokens += b.cacheWriteTokens
}

/** Blocks that still need a model summary: no cache entry, not given up on, raw text still there. */
async function missing($: EngineInterface, s: Sess, blocks: readonly Block[]): Promise<Block[]> {
  const now = Date.now()
  const out: Block[] = []
  for (const b of blocks) {
    const k = keyOf(s, b)
    if (s.standIns.has(k) || (s.fails.get(k) ?? 0) >= MAX_FAILS) continue
    if ((await cacheGet($, s.cache, k, now)) !== undefined) continue
    await seedFromOld($, s, b, k, now)
    // Without the raw text only a block whose light text is known can still be summarised.
    if (b.events.some(e => e.raw === null) && s.partial.get(k)?.light === undefined) continue
    out.push(b)
  }
  return out
}

/** One model call through Claude Code, as the benchmark ran them; never throws. */
function completeFn($: EngineInterface, model: string, deadline: number | undefined): CompleteFn {
  return async req => {
    const left = deadline === undefined ? 600000 : Math.max(5000, deadline - Date.now())
    try {
      const r = await $.model.complete({
        model,
        system: req.system,
        prompt: req.prompt,
        maxTokens: req.maxTokens,
        effort: SUMMARY_EFFORT[model] ?? 'medium',
        thinking: true,
        timeoutMs: Math.min(600000, left),
      })
      return r.isAnswered ? { text: r.text, usage: r.usage } : { usage: r.usage, error: r.reason }
    } catch (err) {
      return { error: errText(err) }
    }
  }
}

export type FloorStats = { stretches: number; cached: number; written: number; failed: number; script: number; ms: number }

type FloorItem = { si: number; input: string; key: string }

/** The model's input for a stretch's floor line and its cache key. */
function floorKey(s: Sess, bs: readonly Block[]): { input: string; key: string } {
  const input = floorInput(bs)
  return { input, key: hashText(`floor|${s.cfg.summarizer}|${FLOOR_VERSION}|${input}`) }
}

/** Has the model's floor line for these blocks been written already? */
async function hasFloor($: EngineInterface, s: Sess, bs: readonly Block[]): Promise<boolean> {
  return (await cacheGet($, s.cache, floorKey(s, bs).key, Date.now())) !== undefined
}

/** Writes floor lines with the model (2 at a time, until the deadline) and caches them. */
async function writeFloors($: EngineInterface, s: Sess, items: readonly FloorItem[], deadline: number | undefined, onLine?: (t: FloorItem, line: string) => void): Promise<{ written: number; failed: number }> {
  const by = s.cfg.summarizer
  const out = { written: 0, failed: 0 }
  if (by === 'script' || items.length === 0) return out
  const complete = completeFn($, SUMMARY_MODEL[by], deadline)
  await pool(items.map(t => async () => {
    if (deadline !== undefined && Date.now() > deadline) return
    const r = await complete({ system: FLOOR_SYS, prompt: t.input, maxTokens: 4000 })
    const line = r.text === undefined ? '' : cleanFloorLine(r.text)
    if (!line) {
      out.failed++
      return
    }
    out.written++
    onLine?.(t, line)
    try {
      await cachePut($, s.cache, t.key, { light: line, heavy: line, line }, by, Date.now())
    } catch {
      // memory copy is kept even when the disk write fails
    }
  }), 2)
  return out
}

/**
 * The floor line of every stretch before `current`: from the cache, else written by the model now
 * (newest first, while time is left; `write` false never calls it), else the script line. `todo` holds
 * the stretches still on a script line.
 */
async function stretchFloor($: EngineInterface, s: Sess, blocks: readonly Block[], current: number, deadline: number | undefined, write: boolean): Promise<{ floor: Floor; stats: FloorStats; todo: FloorItem[] }> {
  const t0 = Date.now()
  const by = s.cfg.summarizer
  const byStretch = new Map<number, Block[]>()
  for (const b of blocks) {
    if (b.stretch >= current) continue
    const list = byStretch.get(b.stretch)
    if (list) list.push(b)
    else byStretch.set(b.stretch, [b])
  }
  const floor: (string | undefined)[] = []
  const stats: FloorStats = { stretches: byStretch.size, cached: 0, written: 0, failed: 0, script: 0, ms: 0 }
  const todo: FloorItem[] = []
  for (const [si, bs] of byStretch) {
    const { input, key } = floorKey(s, bs)
    const hit = by === 'script' ? undefined : await cacheGet($, s.cache, key, Date.now())
    if (hit !== undefined) {
      floor[si] = hit.line
      stats.cached++
      continue
    }
    floor[si] = scriptFloorLine(bs) || undefined
    if (by !== 'script') todo.push({ si, input, key })
  }
  todo.sort((a, b) => b.si - a.si)
  if (write) {
    const done = new Set<number>()
    const r = await writeFloors($, s, todo, deadline, (t, line) => {
      floor[t.si] = line
      done.add(t.si)
    })
    stats.written = r.written
    stats.failed = r.failed
    for (let i = todo.length - 1; i >= 0; i--) if (done.has((todo[i] as FloorItem).si)) todo.splice(i, 1)
  }
  stats.script = stats.stretches - stats.cached - stats.written
  stats.ms = Date.now() - t0
  return { floor, stats, todo }
}

/** Summarises blocks with the configured model and stores the results. */
async function summarizeBlocks($: EngineInterface, s: Sess, blocks: readonly Block[], deadline: number | undefined): Promise<SumStats & { blocks: number; standIns: number; ms: number }> {
  const t0 = Date.now()
  const by = s.cfg.summarizer
  if (by === 'script' || blocks.length === 0) return { ...newStats(), blocks: 0, standIns: 0, ms: 0 }
  const byId = new Map(blocks.map(b => [keyOf(s, b), b] as const))
  const items = blocks.map(b => ({ id: keyOf(s, b), raw: blockRaw(b) ?? '', s4: b.s4, known: s.partial.get(keyOf(s, b)) }))
  const complete = completeFn($, SUMMARY_MODEL[by], deadline)
  const out = await summarizeWithModel(items, complete, { concurrency: 3, isExpired: () => deadline !== undefined && Date.now() > deadline })
  // A block cut short by the deadline is not a failed block: it is tried again later, in full.
  const timedOut = deadline !== undefined && Date.now() > deadline
  let standIns = 0
  for (const [id, t] of out.done) {
    if (t.standIn.length === 0) {
      s.partial.delete(id)
      try {
        await cachePut($, s.cache, id, t, by, Date.now())
      } catch {
        // memory copy is kept even when the disk write fails
      }
    } else {
      standIns++
      const real: Partial<Tiers> = {}
      for (const k of ['light', 'heavy', 'line'] as const) if (!t.standIn.includes(k)) real[k] = t[k]
      if (Object.keys(real).length > 0) s.partial.set(id, real)
      if (timedOut) continue
      const n = (s.fails.get(id) ?? 0) + 1
      s.fails.set(id, n)
      const b = byId.get(id)
      if (n >= MAX_FAILS) s.standIns.set(id, b ? fallbackTiers(s, b) : { light: t.light, heavy: t.heavy, line: t.line })
    }
  }
  return { ...out.stats, blocks: out.done.size, standIns, ms: Date.now() - t0 }
}

/**
 * Tiers for a block with no finished model summary: what a model already wrote for it, the rest from
 * the script summariser (no call), which beats cutting the raw log.
 */
function fallbackTiers(s: Sess, b: Block): Tiers {
  return { ...scriptTiers(b.events), ...(s.partial.get(keyOf(s, b)) ?? {}) }
}

/** The parts of a block the layout reads besides its summaries. */
function layoutFields(b: Block): LayoutBlock {
  return { stretch: b.stretch, s4: b.s4, uv: b.uv, ...(b.uvLong ? { uvLong: true } : {}), ...(b.t0 !== undefined ? { t0: b.t0, t1: b.t1 } : {}) }
}

/**
 * The finished blocks a compaction now would show as summaries and that have none yet: a first fit
 * over the live session with guessed summary sizes (the messages Claude Code keeps are not known yet).
 */
async function likelyNeeded($: EngineInterface, s: Sess, blocks: readonly Block[]): Promise<Block[]> {
  if (s.cfg.summarizer === 'script' || blocks.length === 0) return []
  const now = Date.now()
  const lbs: LayoutBlock[] = []
  for (const b of blocks) {
    const t = (await cacheGet($, s.cache, keyOf(s, b), now)) ?? s.standIns.get(keyOf(s, b))
    lbs.push({ ...layoutFields(b), guess: guessSizes(b.rawLen), ...(t ? { light: t.light, heavy: t.heavy, line: t.line } : {}) })
  }
  const current = (blocks[blocks.length - 1] as Block).stretch
  const fit = fitLayout(lbs, s.cfg.budgetTokens - 3000, s.cfg.charsPerToken, current)
  const want = blocks.filter((b, i) => b.isFinal && fit.assign[i] !== null && fit.assign[i] !== 'S4' && (lbs[i] as LayoutBlock).light === undefined)
  return missing($, s, want)
}

/** Drops raw texts no longer needed: blocks of closed stretches that are summarised or past the horizon. */
function dropRaw(s: Sess, blocks: readonly Block[]): void {
  if (blocks.length === 0) return
  const lastStretch = (blocks[blocks.length - 1] as Block).stretch
  const keep = new Set(withinHorizon(s, blocks))
  // Blocks near the horizon keep their hash (so cached summaries still match after the raw text
  // is gone); older ones are never shown and are not worth hashing.
  const near = new Set(withinHorizon(s, blocks, 2))
  for (const b of blocks) {
    if (b.stretch >= lastStretch) continue
    if (s.cfg.summarizer === 'script') {
      for (const e of b.events) e.raw = null
      continue
    }
    if (near.has(b)) blockHashOf(b)
    const isDone = near.has(b) && (s.cache.mem.has(keyOf(s, b)) || s.standIns.has(keyOf(s, b)))
    if (isDone || !keep.has(b)) for (const e of b.events) e.raw = null
  }
}

const catchUpSize = (s: Sess): number => s.catchUp.blocks.size + s.catchUp.floors.size

/**
 * Writes what the last compaction showed as script text: the model summaries of those blocks and
 * the floor lines, so the next compaction has them. Runs whatever the context level.
 */
async function runCatchUp($: EngineInterface, s: Sess, reason: string): Promise<void> {
  if (catchUpSize(s) === 0) return
  const { blocks, floors } = s.catchUp
  s.catchUp = newCatchUp()
  if (s.cfg.summarizer === 'script') return
  const t0 = Date.now()
  // Newest first, as at a compaction.
  const todo = (await missing($, s, [...blocks.values()])).reverse()
  const r = todo.length > 0 ? await summarizeBlocks($, s, todo, undefined) : undefined
  const items: FloorItem[] = []
  for (const [key, input] of floors) if ((await cacheGet($, s.cache, key, Date.now())) === undefined) items.push({ si: 0, input, key })
  const f = await writeFloors($, s, items, undefined)
  await log($, s, { event: 'catch-up', reason, queuedBlocks: blocks.size, queuedFloors: floors.size, floorsWritten: f.written, floorsFailed: f.failed, ...(r ?? { blocks: 0 }), ms: Date.now() - t0 })
}

/** Starts the background catch-up soon, off the compaction's clock. */
export function kickCatchUp($: EngineInterface, s: Sess, delayMs = 1500): void {
  if (catchUpSize(s) === 0) return
  $.clock.after(delayMs, () => void prepare($, s, 'after-compact'))
}

/** Background work: summarise the finished blocks a coming compaction may need. */
export async function prepare($: EngineInterface, s: Sess, reason: string): Promise<void> {
  if (s.prep.isRunning || !s.cfg.enabled) return
  s.prep.isRunning = true
  s.prep.lastStart = Date.now()
  try {
    await setUp($, s)
    // Always read the transcript ahead (in every mode), so a compaction only reads the last part.
    const t0 = Date.now()
    const before = s.tx?.offset ?? 0
    await refreshTranscript($, s)
    const parseMs = Date.now() - t0
    const readBytes = (s.tx?.offset ?? 0) - before
    if (parseMs > 2000) await log($, s, { event: 'transcript-read', reason, readBytes, ms: parseMs })
    await runCatchUp($, s, reason)
    const blocks = liveBlocks(s)
    if (s.cfg.summarizer !== 'script' && s.cfg.prepareInBackground) {
      const lv = await contextLevel($)
      const point = lv.threshold ?? lv.window
      if (lv.tokens >= (s.cfg.prepareFromPercent / 100) * point) {
        const todo = await missing($, s, withinHorizon(s, blocks).filter(b => b.isFinal))
        if (todo.length > 0) {
          const r = await summarizeBlocks($, s, todo, undefined)
          await log($, s, { event: 'prepare', reason, contextTokens: lv.tokens, point, sessionBlocks: blocks.length, parseMs, ...r })
        }
        if (blocks.length > 0) {
          const f = await stretchFloor($, s, blocks, (blocks[blocks.length - 1] as Block).stretch, undefined, true)
          if (f.stats.written + f.stats.failed > 0) await log($, s, { event: 'prepare-floor', reason, ...f.stats })
        }
      }
    }
    dropRaw(s, blocks)
  } catch (err) {
    await log($, s, { event: 'prepare-error', reason, error: errText(err) })
  } finally {
    s.prep.isRunning = false
    // A compaction while this ran may have left work behind.
    kickCatchUp($, s, 2000)
  }
}

/** At a natural break: prepare, then compact if the context is past the configured share. */
export async function onIdle($: EngineInterface, s: Sess): Promise<void> {
  if (s.idle.isRunning || !s.cfg.enabled) return
  s.idle.isRunning = true
  try {
    if ((await $.session.info()).state?.status !== 'idle') return
    await prepare($, s, 'idle')
    if (!s.cfg.naturalBreak) return
    if ((await $.session.info()).state?.status !== 'idle') return
    const lv = await contextLevel($)
    if (!lv.isAuto || lv.threshold === undefined || lv.threshold <= 0) return
    const pct = (100 * lv.tokens) / lv.threshold
    if (pct < s.cfg.naturalBreakPercent) return
    // Don't try again and again if a compaction didn't bring the context down.
    const now = Date.now()
    if (now - s.nb.lastAt < 600000 && lv.tokens < s.nb.lastTokens + 0.05 * lv.threshold) return
    s.nb = { lastAt: now, lastTokens: lv.tokens }
    if (s.noDirectCompact !== undefined && !s.cfg.naturalBreakCommand) return
    await log($, s, { event: 'natural-break', contextTokens: lv.tokens, threshold: lv.threshold, pct: Math.round(pct) })
    $.ui.toast(`Compacting now, at a natural break (${Math.round(pct)}% of the auto-compact point)`)
    await naturalCompact($, s)
  } catch (err) {
    await log($, s, { event: 'idle-error', error: errText(err) })
  } finally {
    s.idle.isRunning = false
  }
}

/**
 * Compacts at a natural break. $.session.compact first: it runs like Claude Code's own compaction. A
 * headless or SDK session refuses it for good (the VS Code extension runs Claude Code as one, and there
 * a compaction can only run as a /compact prompt), so there the plugin sends /compact itself, which
 * shows as a prompt row. Any other refusal is logged and nothing else is tried.
 */
export async function naturalCompact($: EngineInterface, s: Sess): Promise<void> {
  if (s.noDirectCompact === undefined) {
    try {
      await $.session.compact({})
      return
    } catch (err) {
      const why = errText(err)
      if (!/headless|\bSDK\b|\(-p\b/i.test(why)) {
        await log($, s, { event: 'natural-break-error', stage: 'session.compact', error: why })
        return
      }
      s.noDirectCompact = why
      await log($, s, { event: 'natural-break-direct-refused', error: why, fallback: s.cfg.naturalBreakCommand ? 'command' : 'none' })
    }
  }
  if (!s.cfg.naturalBreakCommand) return
  s.ownCompactAt = Date.now()
  try {
    await $.command.run({ command: 'compact', args: '' })
  } catch (err) {
    s.ownCompactAt = 0
    await log($, s, { event: 'natural-break-error', stage: 'command', error: errText(err) })
  }
}

/** Who started a compaction, for the log: Claude Code's trigger, or the plugin's natural break. */
function startedBy(s: Sess, trigger: string): string {
  if (trigger === 'plugin') return 'natural-break'
  if (trigger === 'manual' && s.ownCompactAt > 0 && Date.now() - s.ownCompactAt < 300000) {
    s.ownCompactAt = 0
    return 'natural-break (/compact sent by the plugin)'
  }
  return trigger === 'manual' ? 'user' : trigger
}

// ---------------------------------------------------------------------------------------------
// Where things stand

/** The state at this compaction, from every event of the conversation (the kept messages too). */
function stateNow(s: Sess, cut: Cut, now: number): State {
  const events: Ev[] = []
  for (const st of cut.stretches) for (const e of st) events.push(e)
  const t = s.tx?.t
  if (t === undefined) return liveState(events, new Map(), now)
  return liveState(events, t.done, now, t.marks, t.marks.results)
}

/** git status in the repos the session edited files in (at most 3, 3 s each); a repo that fails is left out. */
async function gitStatus($: EngineInterface, s: Sess, st: State): Promise<{ repos: RepoStatus[]; ms: number }> {
  const t0 = Date.now()
  if (st.edited.length === 0) return { repos: [], ms: 0 }
  const hasGit = async (d: string): Promise<boolean> => {
    const k = d.toLowerCase()
    const known = s.gitDirs.get(k)
    if (known !== undefined) return known
    let ok = false
    try {
      await $.fs.stat(joinPath(d, '.git'))
      ok = true
    } catch {
      ok = false
    }
    s.gitDirs.set(k, ok)
    return ok
  }
  try {
    const roots = await repoRoots(st.edited, hasGit)
    const got = await Promise.all(roots.map(async root => {
      try {
        const r = await $.process.run(['git', '--no-optional-locks', '-c', 'core.quotePath=false', '-C', root, 'status', '--porcelain=v1', '-b', '--untracked-files=normal'], { timeoutMs: 3000 })
        return r.exitCode === 0 ? parseGitStatus(root, r.stdout, st.edited) : undefined
      } catch {
        return undefined
      }
    }))
    return { repos: got.filter((r): r is RepoStatus => r !== undefined), ms: Date.now() - t0 }
  } catch {
    return { repos: [], ms: Date.now() - t0 }
  }
}

// ---------------------------------------------------------------------------------------------
// Compaction

function messageChars(m: SessionMessage): number {
  let n = m.text.length
  for (const u of m.toolUses) n += JSON.stringify(u.input ?? '').length + 40
  for (const r of m.toolResults ?? []) n += (r.text ?? '').length + 40
  return n
}

function keptChars(kept: readonly SessionMessage[]): number {
  let n = 0
  for (const m of kept) n += messageChars(m)
  return n
}

/**
 * Skip mode: where the verbatim tail starts. The earliest assistant message from which the tail
 * stays under `capChars` (a conversation can carry on from an assistant message; a tool result
 * can't start one), else the last assistant message. Undefined when there is none.
 */
export function tailStart(msgs: readonly SessionMessage[], capChars: number): number | undefined {
  let size = 0
  let best: number | undefined
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i] as SessionMessage
    size += messageChars(m)
    if (m.role !== 'assistant') continue
    if (best !== undefined && size > capChars) break
    best = i
  }
  return best
}

type Cut = { stretches: Ev[][]; index: number; by: 'handle' | 'fingerprint' }

/** Where the messages Claude Code kept start, in the newest stretch of the transcript. */
function findCut(s: Sess, kept: readonly SessionMessage[]): Cut | undefined {
  if (s.tx === undefined) return undefined
  const { stretches, rowStart } = buildStretches(s.tx.t.chain())
  const first = kept[0] as SessionMessage
  const h = first.handle ?? first.uuid
  if (h !== undefined && rowStart.has(h)) return { stretches, index: rowStart.get(h) as number, by: 'handle' }
  // By content: the kept messages' events, matched against the end of the newest stretch.
  const fps = kept.flatMap(m => messageFingerprints(m))
  const last = stretches[stretches.length - 1] ?? []
  if (fps.length === 0) return undefined
  for (let j = last.length - 1; j >= 0; j--) {
    if (last[j]?.fp !== fps[0]) continue
    let ok = true
    for (let k = 1; k < fps.length && j + k < last.length; k++) {
      if (last[j + k]?.fp !== fps[k]) {
        ok = false
        break
      }
    }
    if (ok) return { stretches, index: j, by: 'fingerprint' }
  }
  return undefined
}

export function frameText(transcriptPath: string, instructions: string | undefined, hasRecall = false): string {
  const lines = [
    MARKER,
    'This session continues from earlier context that was compacted. Below is the earlier part of the session, condensed. The messages after this one are the newest ones from before the compaction, word for word.',
    'Continue from where it left off. Do not acknowledge this summary, do not recap, and do not open with "picking up" or anything like it. Just take the next step, as if nothing happened.',
    hasRecall
      ? `If you need exact details that were cut (wording, numbers, decisions, when something happened), search them with the recall tool; full tool output is in the transcript at: ${transcriptPath}`
      : `If you need exact details that were cut (full tool output, file contents, long messages), read the full transcript at: ${transcriptPath}`,
  ]
  if (instructions && instructions.trim()) lines.push(`The compaction was asked to keep in mind: ${instructions.trim()}`)
  lines.push('', '=== EARLIER IN THIS SESSION (compacted) ===')
  return lines.join('\n') + '\n'
}

/** Builds the compaction result from core's result, or throws a Fallback. */
async function build($: EngineInterface, e: SessionCompactInput, core: SessionCompacted, s: Sess, deadline: number): Promise<{ result: SessionCompacted; info: Record<string, unknown> }> {
  const kept = coreKept(e.messages, core)
  if (kept.length === 0) throw new Fallback('no-kept-messages')
  const { text, info } = await history($, e, kept, s, deadline)
  const result: SessionCompacted = {
    messages: [summaryRow(s, core, text), ...kept],
    tokensBefore: core.tokensBefore,
    usage: core.usage,
  }
  return { result, info }
}

/**
 * The message that carries the rebuilt history. Claude Code's own summary message keeps its handle, so
 * its row stays the one the screen shows as a collapsed "Compacted" line; the session.append hook
 * (door compaction) swaps the history in as the row is stored, so the model reads ours. With no
 * handle on core's summary: a message of our own, which shows as a plain user message.
 */
function summaryRow(s: Sess, core: SessionCompacted, text: string): SessionMessage {
  const sum = core.messages[0]
  if (sum !== undefined && sum.handle !== undefined && sum.role === 'user' && sum.text.trim() !== '') {
    s.swap = { from: sum.text, to: text, at: Date.now() }
    return sum
  }
  s.swap = undefined
  return { role: 'user', text, toolUses: [] }
}

/** At session.append (door compaction): the rebuilt history if `rowText` is core's summary row, once. */
export function takeSwap(s: Sess, rowText: string): string | undefined {
  const sw = s.swap
  if (sw === undefined) return undefined
  const same = rowText === sw.from || (sw.from.length >= 200 && rowText.startsWith(sw.from.slice(0, 200)))
  if (!same) return undefined
  s.swap = undefined
  return sw.to
}

/** The messages core kept: everything after its one new summary message (re-adds ride on their handles). */
function coreKept(input: readonly SessionMessage[], core: SessionCompacted): SessionMessage[] {
  const inHandles = new Set(input.map(m => m.handle).filter((h): h is string => h !== undefined))
  const cm = core.messages
  const fresh = cm.filter(m => m.handle === undefined || !inHandles.has(m.handle))
  if (fresh.length !== 1 || fresh[0] !== cm[0] || cm[0]?.role !== 'user') throw new Fallback('unexpected-core-shape', `${fresh.length} new of ${cm.length}`)
  return cm.slice(1)
}

/**
 * The rebuilt history (frame + layout) for everything before `kept`, or throws a Fallback. First the
 * layout with no model call: blocks and floor lines with no model text yet show the script version.
 * If more than quickCompactMax blocks or floor lines would show that way, or the script text would
 * push old blocks out (and compactWaitSeconds is above 0), the model writes them now, until the
 * deadline, as before 0.1.8. Whatever still shows as
 * script text is queued for the model to write right after the compaction.
 */
async function history($: EngineInterface, e: SessionCompactInput, kept: readonly SessionMessage[], s: Sess, deadline: number): Promise<{ text: string; info: Record<string, unknown> }> {
  const cfg = s.cfg
  const cpt = cfg.charsPerToken
  const mayWait = cfg.compactWaitSeconds > 0 && cfg.summarizer !== 'script'
  let cut = findCut(s, kept)
  if (cut === undefined) {
    await refreshTranscript($, s)
    cut = findCut(s, kept)
  }
  if (cut === undefined) throw new Fallback('cut-not-found')

  const tailTokens = Math.floor(keptChars(kept) / cpt) + 60
  const frame = frameText(s.tx?.path ?? '', e.instructions, s.cfg.recall)
  // 3 tokens spare: every part is rounded down on its own, and their sum may not end up over the budget.
  let layoutBudget = cfg.budgetTokens - tailTokens - Math.floor(frame.length / cpt) - 3
  if (layoutBudget < MIN_LAYOUT_TOKENS) throw new Fallback('tail-too-big', `${tailTokens} tokens kept`)
  // Where things stand: facts from the transcript now, git in the background while the layout is prepared.
  // A failure here only costs the block, never the history.
  const now0 = Date.now()
  let stateError: string | undefined
  let st: State | undefined
  try {
    st = cfg.stateBlock ? stateNow(s, cut, now0) : undefined
  } catch (err) {
    stateError = errText(err)
  }
  const gitP = st !== undefined && cfg.stateGit ? gitStatus($, s, st) : Promise.resolve({ repos: [] as RepoStatus[], ms: 0 })

  const current = cut.stretches.length - 1
  const hist = cut.stretches.map((ev, i) => (i === current ? ev.slice(0, cut.index) : ev))
  const blocks = makeBlocks(hist, false)
  if (blocks.length === 0) throw new Fallback('no-history')
  if (cfg.debugForceFallback === 'layout') throw new Fallback('forced-layout')

  const now = Date.now()
  // Only blocks inside the horizon can show; older ones are left to the stand-ins (and get dropped).
  const horizon = new Set(withinHorizon(s, blocks))
  const keyAt = (i: number): string => keyOf(s, blocks[i] as Block)
  const lbs: LayoutBlock[] = blocks.map(b => ({ ...layoutFields(b), guess: guessSizes(b.rawLen) }))
  const fill = async (i: number): Promise<boolean> => {
    const lb = lbs[i] as LayoutBlock
    if (lb.light !== undefined) return true
    const b = blocks[i] as Block
    if (!horizon.has(b)) return false
    const t: Tiers | undefined = cfg.summarizer === 'script' ? scriptTiers(b.events) : (await cacheGet($, s.cache, keyAt(i), now)) ?? s.standIns.get(keyAt(i))
    if (t === undefined) return false
    lb.light = t.light
    lb.heavy = t.heavy
    lb.line = t.line
    return true
  }
  for (let i = 0; i < lbs.length; i++) await fill(i)
  const header = blocks.some(b => b.t0 !== undefined) ? `${HDR_TIERS} Times are local (UTC${utcOffset(now0)}).` : HDR_TIERS
  const git = await gitP
  let stateText = ''
  try {
    stateText = st !== undefined ? renderState(st, git.repos) : ''
  } catch (err) {
    stateError = errText(err)
  }
  if (stateText) layoutBudget -= Math.floor((stateText.length + 2) / cpt)
  if (layoutBudget < MIN_LAYOUT_TOKENS) throw new Fallback('tail-too-big', `${tailTokens} tokens kept, state ${stateText.length} chars`)

  // Blocks with no summary get fallback tiers (script text), then the fit uses real sizes only.
  const withFallback = (): { lbs: LayoutBlock[]; standIn: Set<number> } => {
    const standIn = new Set<number>()
    const out = lbs.map((lb, i) => {
      if (lb.light !== undefined) return lb
      standIn.add(i)
      return { ...lb, ...fallbackTiers(s, blocks[i] as Block), guess: undefined }
    })
    return { lbs: out, standIn }
  }
  // The layout with no model call: cached floor lines (script lines for the rest), script text for
  // blocks with no summary yet.
  let fl = await stretchFloor($, s, blocks, current, deadline, false)
  let q = withFallback()
  let fit = fitLayout(q.lbs, layoutBudget, cpt, current, header, fl.floor)
  // Script text is longer than a summary, so it can push the oldest blocks out. The layout with
  // summary-sized guesses says how many would go anyway.
  const guessFit = fitLayout(lbs, layoutBudget, cpt, current, header, fl.floor)
  const quick = {
    blocks: [...q.standIn].filter(i => fit.assign[i] !== null && fit.assign[i] !== 'S4' && horizon.has(blocks[i] as Block)).length,
    floors: fl.todo.length,
    pushedOut: Math.max(0, fit.dropped - guessFit.dropped),
  }
  // Only worth a wait when more than a little is missing (benchmark: one block or line on script text
  // recalls as well as waiting, seven do not), or when the script text would push blocks out.
  const wait = mayWait && (quick.blocks > cfg.quickCompactMax || quick.floors > cfg.quickCompactMax || quick.pushedOut > 0)
  const sum = { ...newStats(), blocks: 0, standIns: 0, ms: 0, rounds: 0 }
  if (wait) {
    // Floor lines are written alongside the block summaries (both stop at the deadline).
    const floorP = stretchFloor($, s, blocks, current, deadline, true)
    for (let round = 0; round < 3; round++) {
      const f = fitLayout(lbs, layoutBudget, cpt, current, header)
      const need = f.assign.map((t, i) => (t !== null && t !== 'S4' && (lbs[i] as LayoutBlock).light === undefined && horizon.has(blocks[i] as Block) ? i : -1)).filter(i => i >= 0)
      if (need.length === 0 || Date.now() > deadline) break
      // Newest first: they show with the most detail, so they matter most if time runs out.
      const todo = (await missing($, s, need.map(i => blocks[i] as Block))).reverse()
      if (todo.length === 0) break
      sum.rounds++
      const r = await summarizeBlocks($, s, todo, deadline)
      addStats(sum, r)
      sum.blocks += r.blocks
      sum.standIns += r.standIns
      sum.ms += r.ms
      for (const i of need) await fill(i)
    }
    fl = await floorP
    q = withFallback()
    fit = fitLayout(q.lbs, layoutBudget, cpt, current, header, fl.floor)
  }
  const standIn = q.standIn
  // Stand-ins that actually show (a block shown in full needs no summary).
  const shownStandIns = [...standIn].filter(i => fit.assign[i] !== null && fit.assign[i] !== 'S4')
  const standInsUsed = shownStandIns.length
  const layout = renderLayout(q.lbs, fit.assign, current, header, fl.floor)
  const text = frame + layout + (stateText ? '\n\n' + stateText : '')
  const total = Math.floor(text.length / cpt) + tailTokens
  if (total > cfg.budgetTokens || cfg.debugForceFallback === 'overrun') throw new Fallback('overrun', `${total} > ${cfg.budgetTokens}`)

  // What showed as script text gets its model version right after the compaction (kickCatchUp):
  // those blocks, the older stretches' floor lines, and the line of the stretch closing now.
  const queued = { blocks: 0, floors: 0 }
  if (cfg.summarizer !== 'script') {
    for (const i of shownStandIns) {
      const b = blocks[i] as Block
      if (!horizon.has(b) || s.standIns.has(keyAt(i))) continue
      s.catchUp.blocks.set(keyAt(i), b)
      queued.blocks++
    }
    for (const t of fl.todo) {
      s.catchUp.floors.set(t.key, t.input)
      queued.floors++
    }
    const closing = blocks.filter(b => b.stretch === current)
    if (closing.length > 0 && !(await hasFloor($, s, closing))) {
      const f = floorKey(s, closing)
      s.catchUp.floors.set(f.key, f.input)
      queued.floors++
    }
  }

  const usedKeys = blocks.map((_, i) => i).filter(i => fit.assign[i] !== null && fit.assign[i] !== 'S4' && !standIn.has(i)).map(keyAt)
  const info = {
    stretches: cut.stretches.length,
    cutBy: cut.by,
    blocks: blocks.length,
    tiers: tierCounts(fit.assign),
    a: Math.round(fit.a),
    dropped: fit.dropped,
    layoutTokens: Math.floor(text.length / cpt),
    tailTokens,
    keptMessages: kept.length,
    estTotalTokens: total,
    waitSeconds: cfg.compactWaitSeconds,
    missingAtStart: quick,
    waited: wait,
    summarizedNow: sum,
    floor: fl.stats,
    standInsUsed,
    catchUp: queued,
    usedKeys: usedKeys.length,
    state: st === undefined ? (stateError ? { error: stateError } : null) : { ...(stateError ? { error: stateError } : {}), chars: stateText.length, running: st.running.length, scheduled: st.scheduled.length, repos: git.repos.length, asked: st.asked.length, gitMs: git.ms },
  }
  // Keep the entries this compaction used from expiring, later and off the hook's clock.
  $.clock.after(1000, () => {
    void cacheTouch($, s.cache, usedKeys, cfg.retentionDays, Date.now()).catch(() => undefined)
    dropRaw(s, liveBlocks(s))
  })
  return { text, info }
}

const TAIL_NOTE = 'This summary is thrown away and replaced by a rebuilt history. Write one short sentence.'

/** Skip mode: our history, the tail Claude Code was not handed back verbatim, then what it kept. */
export function assembleSkip(p: PendingSkip, core: SessionCompacted, s: Sess): SessionCompacted {
  const kept = coreKept(p.tail, core)
  let own = p.tail
  if (kept.length > 0) {
    const at = p.tail.findIndex(m => m.handle !== undefined && m.handle === kept[0]?.handle)
    const rest = at < 0 ? [] : p.tail.slice(at)
    if (at < 0 || rest.length !== kept.length || rest.some((m, i) => m.handle !== kept[i]?.handle)) throw new Fallback('tail-mismatch')
    own = p.tail.slice(0, at)
  }
  return { messages: [summaryRow(s, core, p.text), ...own, ...kept], tokensBefore: p.tokensBefore, usage: core.usage }
}

/**
 * Skip mode. Everything that can fail runs first; on failure Claude Code's full compaction runs as
 * usual. Then Claude Code runs over the tail only (quick, and it still builds what it re-adds), and
 * the result is put together. A failure after that runs the full compaction after all.
 */
async function compactSkip($: EngineInterface, e: SessionCompactInput, next: (e: SessionCompactInput) => Promise<SessionCompactResult>, s: Sess): Promise<SessionCompactResult> {
  const cfg = s.cfg
  const t0 = Date.now()
  const deadline = t0 + cfg.compactWaitSeconds * 1000
  let built: { text: string; info: Record<string, unknown> }
  let tail: SessionMessage[]
  let tokensBefore: number | undefined
  try {
    await setUp($, s)
    if (cfg.debugForceFallback === 'prepare') throw new Fallback('forced-prepare')
    await refreshTranscript($, s)
    const start = tailStart(e.messages, Math.floor(cfg.budgetTokens * 0.2 * cfg.charsPerToken))
    if (start === undefined || start === 0) throw new Fallback('no-tail-start')
    tail = e.messages.slice(start)
    built = await history($, e, tail, s, deadline)
    tokensBefore = await contextLevel($).then(l => l.tokens || undefined, () => undefined)
  } catch (err) {
    const reason = err instanceof Fallback ? err.reason : 'error'
    await log($, s, { event: 'fallback', mode: 'skip', stage: 'before-tail', trigger: e.trigger, reason, error: errText(err), ms: Date.now() - t0 })
    $.ui.toast(`Compaction: running Claude Code's own (${reason}); details in the plugin log`)
    return next(e)
  }
  s.pendingSkip = { text: built.text, tail, tokensBefore, info: built.info, t0 }
  const tc = Date.now()
  const core = await next({ ...e, messages: tail, instructions: TAIL_NOTE })
  const coreMs = Date.now() - tc
  if (core.skip !== undefined) {
    s.pendingSkip = undefined
    return core
  }
  try {
    if (cfg.debugForceFallback === 'throw-after-core') throw new Fallback('forced-after-tail')
    // Test switch: hang, so the engine's budget runs out and the .catch handler puts the result together.
    if (cfg.debugForceFallback === 'timeout') await new Promise<void>(() => undefined)
    const result = assembleSkip(s.pendingSkip, core, s)
    s.pendingSkip = undefined
    await log($, s, { event: 'compact', mode: 'skip', trigger: e.trigger, startedBy: startedBy(s, e.trigger), ms: Date.now() - t0, coreMs, tailMessages: tail.length, summarizer: cfg.summarizer, ...built.info })
    kickCatchUp($, s)
    return result
  } catch (err) {
    s.pendingSkip = undefined
    s.swap = undefined
    const reason = err instanceof Fallback ? err.reason : 'error'
    await log($, s, { event: 'fallback', mode: 'skip', stage: 'after-tail', trigger: e.trigger, reason, error: errText(err), ms: Date.now() - t0 })
    $.ui.toast(`Compaction: running Claude Code's own (${reason}); details in the plugin log`)
    return next(e)
  }
}

/** The `session.compact` hook. */
export async function compactHook($: EngineInterface, e: SessionCompactInput, next: (e: SessionCompactInput) => Promise<SessionCompactResult>, s: Sess): Promise<SessionCompactResult> {
  const cfg = s.cfg
  s.pendingSkip = undefined
  s.swap = undefined
  if (!cfg.enabled || e.agentId !== undefined) return next(e)
  if (e.trigger === 'precompute') return cfg.skipBuiltinSummary ? { skip: 'better-compaction builds the history itself' } : next(e)
  if (cfg.skipBuiltinSummary) return compactSkip($, e, next, s)
  const t0 = Date.now()
  const deadline = t0 + cfg.compactWaitSeconds * 1000
  const mayWait = cfg.compactWaitSeconds > 0 && cfg.summarizer !== 'script'
  // Prepare while core compacts: read the transcript and summarise finished blocks still missing.
  // Without a wait the model starts on them in the background: what it finishes while Claude Code
  // writes its own summary is used, the rest shows as script text and is written after.
  const pre = (async (): Promise<unknown> => {
    await setUp($, s)
    if (cfg.debugForceFallback === 'prepare') throw new Fallback('forced-prepare')
    await refreshTranscript($, s)
    const todo = await likelyNeeded($, s, liveBlocks(s))
    if (!mayWait) {
      for (const b of todo) s.catchUp.blocks.set(keyOf(s, b), b)
      kickCatchUp($, s, 0)
      return undefined
    }
    return todo.length > 0 ? summarizeBlocks($, s, todo, deadline) : undefined
  })().then(r => ({ ok: true as const, r }), (err: unknown) => ({ ok: false as const, err }))

  const core = await next(e)
  const coreMs = Date.now() - t0
  if (core.skip !== undefined) return core
  if (cfg.debugForceFallback === 'throw-after-core') throw new Error('forced failure after core (test switch)')
  // Test switch: hang, so the engine's budget runs out and the .catch replays core's result.
  if (cfg.debugForceFallback === 'timeout') await new Promise<void>(() => undefined)
  try {
    const p = await pre
    if (!p.ok) throw p.err
    const { result, info } = await build($, e, core, s, deadline)
    await log($, s, {
      event: 'compact',
      trigger: e.trigger,
      startedBy: startedBy(s, e.trigger),
      ms: Date.now() - t0,
      coreMs,
      coreTokensBefore: core.tokensBefore ?? null,
      coreTokensAfter: core.tokensAfter ?? null,
      summarizer: cfg.summarizer,
      prepared: p.r ?? null,
      ...info,
    })
    kickCatchUp($, s)
    return result
  } catch (err) {
    const reason = err instanceof Fallback ? err.reason : 'error'
    await log($, s, { event: 'fallback', trigger: e.trigger, reason, error: errText(err), ms: Date.now() - t0, coreMs })
    s.swap = undefined
    $.ui.toast(`Compaction: kept Claude Code's own summary (${reason}); details in the plugin log`)
    return core
  }
}

export { joinPath }
