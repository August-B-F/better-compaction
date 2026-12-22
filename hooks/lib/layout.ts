// The B45 layout (round-2 eval: layouts.layout_budget). Blocks are tiered by age, where age is the
// cleaned (S4) size of everything newer: S4 for age < a, light < 2a, heavy < 4a, one-line beyond.
// The largest a whose rendered layout fits the budget wins (binary search over block boundaries).
// If even all one-line summaries are too big, the oldest blocks are dropped.

import { fmtRange, fmtTime } from './text'

export type Tier = 'S4' | 'light' | 'heavy' | 'line'

export const TIER_LABEL: Record<Tier, string> = {
  S4: 'cleaned log: user and assistant text verbatim, tool output as stubs',
  light: 'summary',
  heavy: 'short summary',
  line: 'one-line summary',
}

export const HDR_TIERS =
  'This session so far, oldest first, in blocks (one per user request). Older blocks are compressed ' +
  'harder: one-line summaries for the oldest, short summaries, fuller summaries, then the newest part as a ' +
  'cleaned log (every user and assistant message verbatim, tool calls on one line, tool output as stubs).'

export type LayoutBlock = {
  /** Stretch index, oldest = 0. */
  stretch: number
  s4: string
  /** User messages verbatim, put in front of the heavy and one-line text (and of the light text when uvLong). */
  uv: string
  /** A user message is too long for the light summary to keep word for word: show uv in front of it too. */
  uvLong?: boolean
  /** Time of the block's first and last event (ms). */
  t0?: number
  t1?: number
  light?: string
  heavy?: string
  line?: string
  /** Character-count guesses for summaries not written yet (first pass only). */
  guess?: { light: number; heavy: number; line: number }
}

export type Assignment = (Tier | null)[]

/** One line per stretch (index = stretch), shown under its header and never dropped; undefined = none. */
export type Floor = readonly (string | undefined)[]

export function estTok(chars: number, cpt: number): number {
  return Math.floor(chars / cpt)
}

/** Rough sizes of the summaries a block will get, used before they exist. */
export function guessSizes(rawLen: number): { light: number; heavy: number; line: number } {
  return { light: Math.min(3200, Math.max(300, Math.round(rawLen * 0.1))), heavy: 420, line: 170 }
}

/** Text of a block in a tier, or undefined when that summary is missing. */
const withUv = (b: LayoutBlock, t: Tier): boolean => Boolean(b.uv) && (t === 'heavy' || t === 'line' || (t === 'light' && Boolean(b.uvLong)))

export function tierText(b: LayoutBlock, t: Tier): string | undefined {
  if (t === 'S4') return b.s4
  const s = b[t]
  if (s === undefined) return undefined
  if (withUv(b, t)) return b.uv + '\n' + s
  return s
}

function tierLen(b: LayoutBlock, t: Tier): number {
  const s = tierText(b, t)
  if (s !== undefined) return s.length
  const g = b.guess?.[t as 'light' | 'heavy' | 'line'] ?? 0
  return withUv(b, t) ? b.uv.length + 1 + g : g
}

export function assignByAge(blocks: readonly LayoutBlock[], a: number, cpt: number): Assignment {
  const out: Assignment = new Array(blocks.length).fill(null)
  let age = 0
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i] as LayoutBlock
    out[i] = age < a ? 'S4' : age < 2 * a ? 'light' : age < 4 * a ? 'heavy' : 'line'
    age += estTok(b.s4.length, cpt)
  }
  return out
}

/** Time range of each stretch over all its blocks (dropped ones too). */
export type Spans = ReadonlyMap<number, { t0: number; t1: number }>

export function stretchSpans(blocks: readonly LayoutBlock[]): Spans {
  const out = new Map<number, { t0: number; t1: number }>()
  for (const b of blocks) {
    if (b.t0 === undefined) continue
    const t1 = b.t1 ?? b.t0
    const r = out.get(b.stretch)
    if (r === undefined) out.set(b.stretch, { t0: b.t0, t1 })
    else {
      if (b.t0 < r.t0) r.t0 = b.t0
      if (t1 > r.t1) r.t1 = t1
    }
  }
  return out
}

function stretchHeader(si: number, current: number, floor: Floor, spans: Spans): string {
  const ago = current - si
  const line = floor[si]
  const sp = spans.get(si)
  const when = sp ? `${fmtRange(sp.t0, sp.t1)}, ` : ''
  return `\n##### Stretch ${si + 1} of the session (${when}${ago === 0 ? 'the newest stretch' : `compacted ${ago} time(s) before the newest stretch`}) #####` + (line ? `\nIn short: ${line}` : '')
}

function blockHeader(n: number, t: Tier, t0: number | undefined): string {
  return `--- Block ${n}${t0 !== undefined ? `, ${fmtTime(t0)}` : ''} (${TIER_LABEL[t]}) ---\n`
}

/**
 * The layout's parts in order (stretch headers and blocks). `current` is the stretch being compacted;
 * stretch headers appear only when the history spans more than one stretch or has a floor line.
 */
function forEachPart(blocks: readonly LayoutBlock[], assign: Assignment, floor: Floor, fn: (kind: 'stretch' | 'block', i: number, n: number) => void): void {
  const multi = new Set(blocks.map(b => b.stretch)).size > 1 || floor.some(Boolean)
  let lastStretch = -1
  let n = 0
  blocks.forEach((b, i) => {
    if (multi && b.stretch !== lastStretch) {
      lastStretch = b.stretch
      fn('stretch', i, n)
    }
    if (assign[i] === null || assign[i] === undefined) return
    n++
    fn('block', i, n)
  })
}

/** Length in characters of the rendered layout, with guesses standing in for missing summaries. */
export function layoutLength(blocks: readonly LayoutBlock[], assign: Assignment, current: number, header: string, floor: Floor = [], spans: Spans = stretchSpans(blocks)): number {
  let len = header.length
  let parts = 0
  forEachPart(blocks, assign, floor, (kind, i, n) => {
    const b = blocks[i] as LayoutBlock
    if (kind === 'stretch') len += stretchHeader(b.stretch, current, floor, spans).length
    else len += blockHeader(n, assign[i] as Tier, b.t0).length + tierLen(b, assign[i] as Tier)
    parts++
  })
  return len + 2 + Math.max(0, parts - 1) * 2
}

export function renderLayout(blocks: readonly LayoutBlock[], assign: Assignment, current: number, header: string, floor: Floor = []): string {
  const spans = stretchSpans(blocks)
  const parts: string[] = []
  forEachPart(blocks, assign, floor, (kind, i, n) => {
    const b = blocks[i] as LayoutBlock
    if (kind === 'stretch') parts.push(stretchHeader(b.stretch, current, floor, spans))
    else {
      const t = assign[i] as Tier
      const s = tierText(b, t)
      if (s === undefined) throw new Error(`missing ${t} summary for block ${i}`)
      parts.push(blockHeader(n, t, b.t0) + s)
    }
  })
  return header + '\n\n' + parts.join('\n\n')
}

export type Fit = { assign: Assignment; a: number; tokens: number; dropped: number }

/** Share of the layout budget the newest blocks always keep as cleaned log (round 4b, fit_fixed). */
export const S4_SHARE = 0.4

/**
 * The layout fit. The largest age boundary a that fits without dropping anything, as long as that
 * keeps at least S4_SHARE of the budget as cleaned log. In long sessions it doesn't: there the old fit
 * fell back to a = 0, every block one line and no cleaned log at all. Then a stays at that share (or
 * the largest boundary below it) and the fewest oldest blocks are dropped instead; their stretch keeps
 * its floor line. Never drops a block that would show in full or as a summary.
 */
export function fitLayout(blocks: readonly LayoutBlock[], budgetTokens: number, cpt: number, current: number, header = HDR_TIERS, floor: Floor = []): Fit {
  const spans = stretchSpans(blocks)
  const f0 = fitByAge(blocks, budgetTokens, cpt, current, header, floor, spans)
  const cap = S4_SHARE * budgetTokens
  if (f0.a >= cap && f0.dropped === 0) return f0
  const cands = [0]
  let age = 0
  for (let i = blocks.length - 1; i >= 0; i--) {
    age += estTok((blocks[i] as LayoutBlock).s4.length, cpt)
    cands.push(age)
  }
  const ok = cands.filter(c => c + 0.5 <= cap)
  for (const c of (ok.length > 0 ? ok : [0]).reverse()) {
    const a = c + 0.5
    const all = assignByAge(blocks, a, cpt)
    const dropFirst = (k: number): Assignment => all.map((t, i) => (i < k ? null : t))
    const size = (k: number): number => estTok(layoutLength(blocks, dropFirst(k), current, header, floor, spans), cpt)
    let l = 0
    let h = blocks.length
    while (l < h) {
      const m = (l + h) >> 1
      if (size(m) <= budgetTokens) h = m
      else l = m + 1
    }
    // Dropping into the cleaned-log or summary band would lose recent work: try a smaller a.
    if (all.slice(0, l).some(t => t === 'S4' || t === 'light')) continue
    if (size(l) > budgetTokens) continue
    return { assign: dropFirst(l), a, tokens: size(l), dropped: l }
  }
  return f0
}

/** Largest age boundary a with the rendered layout within budgetTokens (layouts.layout_budget). */
function fitByAge(blocks: readonly LayoutBlock[], budgetTokens: number, cpt: number, current: number, header: string, floor: Floor, spans: Spans): Fit {
  const cands = [0]
  let age = 0
  for (let i = blocks.length - 1; i >= 0; i--) {
    age += estTok((blocks[i] as LayoutBlock).s4.length, cpt)
    cands.push(age)
  }
  let best: Fit | undefined
  let lo = 0
  let hi = cands.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const a = (cands[mid] as number) + 0.5
    const asg = assignByAge(blocks, a, cpt)
    const size = estTok(layoutLength(blocks, asg, current, header, floor, spans), cpt)
    if (size <= budgetTokens) {
      best = { assign: asg, a, tokens: size, dropped: 0 }
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  if (best !== undefined) return best
  // Even all one-line is too big: drop the fewest oldest blocks that makes it fit (size falls as
  // more are dropped, so a binary search finds the same count as dropping one at a time).
  const all = assignByAge(blocks, 0, cpt)
  const dropFirst = (k: number): Assignment => all.map((t, i) => (i < k ? null : t))
  const fits = (k: number): boolean => estTok(layoutLength(blocks, dropFirst(k), current, header, floor, spans), cpt) <= budgetTokens
  let l = 0
  let h = blocks.length
  while (l < h) {
    const m = (l + h) >> 1
    if (fits(m)) h = m
    else l = m + 1
  }
  const asg = dropFirst(l)
  return { assign: asg, a: 0, tokens: estTok(layoutLength(blocks, asg, current, header, floor, spans), cpt), dropped: l }
}

export function tierCounts(assign: Assignment): Record<string, number> {
  const out: Record<string, number> = {}
  for (const t of assign) out[t ?? 'dropped'] = (out[t ?? 'dropped'] ?? 0) + 1
  return out
}
