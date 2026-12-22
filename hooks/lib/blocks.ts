// Blocks: one per typed user turn, as in the benchmark (layouts.make_blocks). A turn bigger than
// maxChars (rendered raw) is cut into parts; tiny consecutive turns are merged.

import { hashText } from './hash'
import { rawHashOf, type Ev } from './transcript'

/** Bump when the summary prompts change, so old cache entries are not reused. */
export const PROMPT_VERSION = 'p2'
/** Older prompt versions whose light and heavy texts are still current (p2 only changed the line prompt). */
export const LIGHT_HEAVY_FROM: readonly string[] = ['p1']

export type Block = {
  events: Ev[]
  /** Index of the stretch (part between two compactions) the block belongs to, oldest = 0. */
  stretch: number
  /** Length of the raw rendering the summariser reads. */
  rawLen: number
  /** Cleaned (S4) rendering. */
  s4: string
  /** The block's user messages verbatim (capped), for the heavy and one-line tiers. */
  uv: string
  /** Content hash of the block's events (identity and cache key part); see blockHashOf. */
  hash?: string
  /** False for the newest block of the newest stretch, which can still grow. */
  isFinal: boolean
  /** Time of the first and last event (ms), when the rows carry one. */
  t0?: number
  t1?: number
  /** A user message here is longer than the summary prompt keeps word for word (LONG_USER). */
  uvLong?: boolean
}

/** Above this many characters the light summary prompt condenses a user message, so the layout shows it whole in front. */
export const LONG_USER = 600

/** Length of ctxlib.render_raw over these events: the raw parts joined by newlines. */
export function rawLength(events: readonly Ev[]): number {
  let n = events.length > 0 ? events.length - 1 : 0
  for (const e of events) n += e.rawLen
  return n
}

export function makeBlockEvents(ev: readonly Ev[], maxChars = 40000, minChars = 3000): Ev[][] {
  const turns: Ev[][] = []
  let cur: Ev[] = []
  for (const e of ev) {
    if (e.kind === 'user' && !e.queued && cur.length > 0) {
      turns.push(cur)
      cur = []
    }
    cur.push(e)
  }
  if (cur.length > 0) turns.push(cur)
  const parts: Ev[][] = []
  for (const t of turns) {
    if (rawLength(t) <= maxChars) {
      parts.push(t)
      continue
    }
    let p: Ev[] = []
    let s = 0
    for (const e of t) {
      const es = e.rawLen
      if (p.length > 0 && s + es > maxChars) {
        parts.push(p)
        p = []
        s = 0
      }
      p.push(e)
      s += es
    }
    if (p.length > 0) parts.push(p)
  }
  const merged: Ev[][] = []
  for (const p of parts) {
    const last = merged[merged.length - 1]
    if (last !== undefined && rawLength(last) < minChars && rawLength(last) + 1 + rawLength(p) <= maxChars) {
      merged[merged.length - 1] = last.concat(p)
    } else {
      merged.push(p)
    }
  }
  return merged
}

export function blockHash(events: readonly Ev[]): string {
  return hashText(events.map(e => rawHashOf(e)).join(','))
}

/** The block's content hash, worked out on first use. */
export function blockHashOf(b: Block): string {
  if (b.hash === undefined) b.hash = blockHash(b.events)
  return b.hash
}

export function toBlock(events: Ev[], stretch: number, isFinal: boolean): Block {
  let t0: number | undefined
  let t1: number | undefined
  for (const e of events) {
    if (e.ts === undefined) continue
    if (t0 === undefined || e.ts < t0) t0 = e.ts
    if (t1 === undefined || e.ts > t1) t1 = e.ts
  }
  const users = events.filter(e => e.kind === 'user')
  const uvLong = users.some(e => (e.uv ?? '').length > LONG_USER + 20)
  return {
    events,
    stretch,
    rawLen: rawLength(events),
    s4: events.map(e => e.s4).join('\n'),
    uv: users.map(e => e.uv ?? '').join('\n'),
    isFinal,
    ...(t0 !== undefined ? { t0, t1 } : {}),
    ...(uvLong ? { uvLong } : {}),
  }
}

/** The raw text the summariser reads, or undefined when an event's raw text was already dropped. */
export function blockRaw(b: Block): string | undefined {
  const out: string[] = []
  for (const e of b.events) {
    if (e.raw === null) return undefined
    out.push(e.raw)
  }
  return out.join('\n')
}

/**
 * Blocks of all stretches, oldest first. `lastOpen`: the newest block of the newest stretch can
 * still grow, so it is not final (when the stretch list is the live session, not a compaction cut).
 */
export function makeBlocks(stretches: readonly (readonly Ev[])[], lastOpen: boolean): Block[] {
  const out: Block[] = []
  stretches.forEach((ev, si) => {
    const groups = makeBlockEvents(ev)
    groups.forEach((g, i) => {
      const isLast = si === stretches.length - 1 && i === groups.length - 1
      out.push(toBlock(g, si, !(lastOpen && isLast)))
    })
  })
  return out
}
