// Tier summaries for blocks: light ("summary"), heavy ("short summary") and line ("one-line
// summary"). Two kinds of summariser:
//   - a model (Sonnet or Haiku) with the benchmark's prompts, batching and retries
//     (round-2 eval: compress.py), run through Claude Code's own model API;
//   - a script with no model call (built from the block's own text).

import { strip } from './text'
import type { Ev } from './transcript'

export const LIGHT_SYS =
  "You clean up a chat log between a user and Claude Code (an AI agent) so it can replace the raw log in the " +
  "agent's context. Summarise each block on its own and keep the order. For each block: keep the user's message " +
  'verbatim if it is under ~600 characters, otherwise keep every instruction, rule, preference and question in it ' +
  'verbatim and condense the rest; then give a compact account of what the agent did and found: exact commands, ' +
  'file paths, URLs, settings, numbers, versions, names, errors and fixes, decisions and why, and the substance of ' +
  'what the agent replied. Drop raw tool output except the key results. Aim for about a tenth of the block\'s ' +
  'length, at most ~450 words per block.'

export const HEAVY_SYS =
  "Re-compress each summarised block of a Claude Code session to at most 60 words. Keep the user's rules " +
  'and corrections verbatim, exact paths, numbers and names that later work may need, decisions and the outcome. ' +
  "Output '=== BLOCK n ===' headers."

// Round 4a3 (2026-12-16): the old line prompt restated the request, which is printed verbatim right
// above the line anyway. This one kept the most one-line recall and read best of four prompts tested.
export const LINE_SYS =
  'Re-compress each summarised block of a Claude Code session to at most two short plain sentences, 35 words ' +
  "in all. The user's own message is shown verbatim next to it, so do not restate the request. Say what was " +
  'done or decided and the result, then the next most important fact, keeping exact numbers, names, paths and ' +
  "versions. No semicolons, no lists. Output '=== BLOCK n ===' headers, the text under each on one line."

export type TierName = 'light' | 'heavy' | 'line'
export type Tiers = { light: string; heavy: string; line: string }

/** Parses '=== BLOCK n ===' sections; a merged 'n-m' header is given to each block in the range. */
export function splitMarked(txt: string): Map<number, string> {
  const res = new Map<number, string>()
  const rx = /===\s*BLOCK\s+(\d+)(?:\s*[-–—]\s*(\d+))?\s*===\s*\n([\s\S]*?)(?=\n===\s*BLOCK\s+\d+|$(?![\s\S]))/g
  for (const m of txt.matchAll(rx)) {
    const a = Number(m[1])
    const b = m[2] !== undefined ? Number(m[2]) : a
    const body = strip(m[3] ?? '')
    for (let k = a; k <= Math.min(b, a + 20); k++) if (!res.has(k)) res.set(k, body)
  }
  return res
}

/** Consecutive groups whose summed sizes stay under maxChars (a single bigger item stands alone). */
export function batches(sizes: readonly number[], maxChars: number): number[][] {
  const out: number[][] = []
  let cur: number[] = []
  let s = 0
  sizes.forEach((bs, i) => {
    if (cur.length > 0 && s + bs > maxChars) {
      out.push(cur)
      cur = []
      s = 0
    }
    cur.push(i)
    s += bs
  })
  if (cur.length > 0) out.push(cur)
  return out
}

export function firstWords(s: string, n: number): string {
  return s.split(/\s+/).filter(Boolean).slice(0, n).join(' ')
}

// ---------------------------------------------------------------------------------------------
// Model summariser

export type CallUsage = {
  input_tokens?: number
  output_tokens?: number
  cache_read_input_tokens?: number
  cache_creation_input_tokens?: number
}

export type CompleteFn = (req: { system: string; prompt: string; maxTokens: number }) => Promise<{ text?: string; usage?: CallUsage; error?: string }>

export type SumStats = { calls: number; failedCalls: number; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number }

/** `known`: tiers a model already wrote in an earlier, unfinished try; only the rest is asked for. */
export type SumItem = { id: string; raw: string; s4: string; known?: Partial<Tiers> }

export type SumOutcome = {
  /** Every item that was attempted: its tiers and which of them are stand-ins (a failed or dropped answer). */
  done: Map<string, Tiers & { standIn: TierName[] }>
  /** Items not attempted because time ran out. */
  undone: string[]
  stats: SumStats
}

export function newStats(): SumStats {
  return { calls: 0, failedCalls: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }
}

/** Runs tasks with at most `n` in flight. */
export async function pool<T>(tasks: (() => Promise<T>)[], n: number): Promise<T[]> {
  const out: T[] = new Array(tasks.length)
  let next = 0
  const worker = async (): Promise<void> => {
    while (next < tasks.length) {
      const i = next++
      out[i] = await (tasks[i] as () => Promise<T>)()
    }
  }
  await Promise.all(Array.from({ length: Math.min(n, tasks.length) }, worker))
  return out
}

/** A light summary far too short for its block: under 25 words for more than 3,000 characters. */
export function isTooShort(light: string | undefined, raw: string): boolean {
  return light !== undefined && raw.length > 3000 && light.trim().split(/\s+/).length < 25
}

/**
 * Summarises items with a model, as the benchmark did: light from the raw blocks in batches of up to
 * 60,000 characters, a single retry for a block the answer left out, then heavy and line from the
 * light summaries in batches of up to 40,000 characters, each with the same retry. Each raw batch is
 * taken all the way to line before the next one starts. Tiers in `known` are not asked for again.
 * A missing tier gets the benchmark's stand-in (the cleaned log cut to 3,000 characters, then its
 * first 60 or 25 words) and is listed in `standIn`; the caller decides what to show instead.
 */
export async function summarizeWithModel(
  items: readonly SumItem[],
  complete: CompleteFn,
  opts: { concurrency?: number; isExpired?: () => boolean } = {},
): Promise<SumOutcome> {
  const stats = newStats()
  const conc = opts.concurrency ?? 3
  const expired = opts.isExpired ?? (() => false)
  const call = async (system: string, prompt: string, maxTokens: number): Promise<string> => {
    stats.calls++
    const r = await complete({ system, prompt, maxTokens })
    const u = r.usage
    if (u) {
      stats.inputTokens += u.input_tokens ?? 0
      stats.outputTokens += u.output_tokens ?? 0
      stats.cacheReadTokens += u.cache_read_input_tokens ?? 0
      stats.cacheWriteTokens += u.cache_creation_input_tokens ?? 0
    }
    if (r.text === undefined) {
      stats.failedCalls++
      return ''
    }
    return r.text
  }

  const light = new Map<number, string>()
  const re: Record<'heavy' | 'line', Map<number, string>> = { heavy: new Map(), line: new Map() }
  items.forEach((it, i) => {
    if (it.known?.light) light.set(i, it.known.light)
    if (it.known?.heavy) re.heavy.set(i, it.known.heavy)
    if (it.known?.line) re.line.set(i, it.known.line)
  })
  const attempted = new Set<number>()
  // Each batch is finished (light, then heavy and line) before the pool takes the next one, so a
  // deadline leaves whole blocks done instead of every block half done.
  const runGroup = async (idx: number[]): Promise<void> => {
    if (expired()) return
    idx.forEach(i => attempted.add(i))
    const need = idx.filter(i => !light.has(i))
    if (need.length > 0) {
      const body = need.map((i, k) => `=== BLOCK ${k + 1} ===\n` + (items[i] as SumItem).raw).join('\n\n')
      const prompt = body + `\n\nWrite one cleaned-up version per block, each starting with its header line '=== BLOCK n ===' (blocks 1..${need.length}).`
      const got = splitMarked(await call(LIGHT_SYS, prompt, 32000))
      need.forEach((i, k) => {
        const t = got.get(k + 1)
        if (t) light.set(i, t)
      })
      // Now and then a block's text ends up under the block before it and its own section says it's empty.
      // Ask for both again, alone. The first answers stay if that fails.
      const redo = new Set<number>()
      need.forEach((i, k) => {
        if (!isTooShort(light.get(i), (items[i] as SumItem).raw)) return
        redo.add(i)
        const prev = need[k - 1]
        if (prev !== undefined) redo.add(prev)
      })
      for (const i of need) {
        if ((light.has(i) && !redo.has(i)) || expired()) continue
        const one = '=== BLOCK 1 ===\n' + (items[i] as SumItem).raw + "\n\nWrite the cleaned-up version, starting with '=== BLOCK 1 ==='."
        const t = splitMarked(await call(LIGHT_SYS, one, 32000)).get(1)
        if (t) light.set(i, t)
      }
    }
    for (const [tier, sys] of [['heavy', HEAVY_SYS], ['line', LINE_SYS]] as const) {
      const todo = idx.filter(i => light.has(i) && !re[tier].has(i))
      const lg = batches(todo.map(i => (light.get(i) as string).length), 40000).map(g => g.map(j => todo[j] as number))
      for (const sub of lg) {
        if (expired()) return
        const body = sub.map((i, k) => `=== BLOCK ${k + 1} ===\n${light.get(i) as string}`).join('\n\n')
        const got = splitMarked(await call(sys, body, 16000))
        sub.forEach((i, k) => {
          const t = got.get(k + 1)
          if (t) re[tier].set(i, t)
        })
        for (const i of sub) {
          if (re[tier].has(i) || expired()) continue
          const t = splitMarked(await call(sys, `=== BLOCK 1 ===\n${light.get(i) as string}`, 16000)).get(1)
          if (t) re[tier].set(i, t)
        }
      }
    }
  }
  await pool(batches(items.map(it => it.raw.length), 60000).map(idx => () => runGroup(idx)), conc)

  const out = new Map<string, Tiers & { standIn: TierName[] }>()
  for (const i of attempted) {
    const it = items[i] as SumItem
    const standIn: TierName[] = []
    let l = light.get(i)
    if (l === undefined) {
      l = it.s4.slice(0, 3000)
      standIn.push('light')
    }
    let h = re.heavy.get(i)
    if (h === undefined) {
      h = firstWords(l, 60)
      standIn.push('heavy')
    }
    let ln = re.line.get(i)
    if (ln === undefined) {
      ln = firstWords(l, 25)
      standIn.push('line')
    }
    out.set(it.id, { light: l, heavy: h, line: ln, standIn })
  }
  const undone = items.filter((_, i) => !attempted.has(i)).map(it => it.id)
  return { done: out, undone, stats }
}

/** The benchmark's stand-ins for a block with no summary at all. */
export function standInTiers(s4: string): Tiers {
  const light = s4.slice(0, 3000)
  return { light, heavy: firstWords(light, 60), line: firstWords(light, 25) }
}

// ---------------------------------------------------------------------------------------------
// Script summariser (no model call)

const USER_HEAD = /^\n### USER[^\n]*:\n/
const ASSISTANT_HEAD = '\n### ASSISTANT:\n'

/** The visible text of a user or assistant event, without its heading. */
export function visibleText(e: Ev): string {
  if (e.kind === 'assistant') return e.s4.startsWith(ASSISTANT_HEAD) ? e.s4.slice(ASSISTANT_HEAD.length) : e.s4
  if (e.kind === 'user') return e.s4.replace(USER_HEAD, '')
  return ''
}

/** One line: the tools used with counts, then what they touched, deduplicated. */
export function toolsLine(events: readonly Ev[], maxTouched = 20): string {
  const counts = new Map<string, number>()
  const touched: string[] = []
  const seen = new Set<string>()
  for (const e of events) {
    if (e.kind !== 'tool_use' || e.tool === undefined) continue
    counts.set(e.tool, (counts.get(e.tool) ?? 0) + 1)
    const t = e.touch
    if (t !== undefined && !seen.has(t)) {
      seen.add(t)
      touched.push(t)
    }
  }
  if (counts.size === 0) return ''
  const tools = [...counts].map(([k, n]) => (n > 1 ? `${k} x${n}` : k)).join(', ')
  const more = touched.length > maxTouched ? ` (+${touched.length - maxTouched} more)` : ''
  const t = touched.slice(0, maxTouched).join('; ')
  return `[tools used: ${tools}${t ? ` | touched: ${t}${more}` : ''}]`
}

const oneSpace = (s: string): string => s.replace(/\s+/g, ' ').trim()

function sentences(s: string): string[] {
  return oneSpace(s).split(/(?<=[.!?])\s+(?=\S)/).filter(Boolean)
}

/** Whole sentences up to about maxWords; a first sentence longer than that is cut at maxWords. */
export function cutAtSentence(text: string, maxWords: number): string {
  const ss = sentences(text)
  const out: string[] = []
  let words = 0
  for (const s of ss) {
    const n = s.split(' ').length
    if (out.length > 0 && words + n > maxWords) break
    if (out.length === 0 && n > maxWords) return s.split(' ').slice(0, maxWords).join(' ') + ' ...'
    out.push(s)
    words += n
  }
  return out.join(' ')
}

const KEY_PATTERNS: RegExp[] = [
  /\b[A-Z][A-Za-z]*(?:Error|Exception)\b|\bE(?!RROR)[A-Z]{3,}\b/g, // error names (TypeError, ENOENT)
  /https?:\/\/[^\s"'<>)\]]+/g, // URLs
  /(?:[A-Za-z]:[\\/]|~\/|\.{1,2}\/|\/)[\w.\-\\/]*[\w\-]|\b[\w.\-]+\/[\w.\-/]*\w|\b[\w\-]+\.(?:py|js|mjs|ts|tsx|rs|go|json|toml|yaml|yml|md|txt|csv|ps1|sh|html|css|java|kt|db|log|conf|cfg|ini|xml|lua|sql)\b/g, // paths and files
  /\b[A-Z][A-Z0-9]*_[A-Z0-9_]+\b|\b[a-z]+(?:[A-Z][a-z0-9]+){1,4}\b/g, // env and setting names
  /\$\d[\d,.]*|\b\d+(?:[.,]\d+)?\s?(?:ms|s|sec|min|h|KB|MB|GB|TB|KiB|MiB|GiB|k|M|%|px|tokens?|chars?|lines?|bytes?|MHz|GHz|Mbit|Gbit|USD|EUR|SEK)(?![A-Za-z])/g, // numbers with units
]

/** Up to `max` distinct key tokens from the text, in pattern priority order, left out when already in `skip`. */
export function keyTokens(text: string, max = 8, skip = ''): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const rx of KEY_PATTERNS) {
    for (const m of text.matchAll(rx)) {
      const t = m[0].replace(/[.,;:]+$/, '')
      if (t.length < 3 || t.length > 120 || seen.has(t) || skip.includes(t) || out.some(x => x.includes(t))) continue
      seen.add(t)
      out.push(t)
      if (out.length >= max) return out
    }
  }
  return out
}

/**
 * Script tiers. light: every user and assistant message verbatim, tool calls and results dropped, plus
 * one line of tools used and what they touched. heavy: the assistant's last message cut to about 60
 * words at a sentence boundary, plus up to 8 key tokens. line: the first sentence of the assistant's
 * last message, at most 25 words. (The layout puts the block's user messages verbatim in front of the
 * heavy and line text, as in every mode.)
 */
export function scriptTiers(events: readonly Ev[]): Tiers {
  const talk = events.filter(e => e.kind === 'user' || e.kind === 'assistant')
  const tl = toolsLine(events)
  const light = [talk.map(e => e.s4).join('\n'), tl].filter(Boolean).join('\n')
  const lastA = [...events].reverse().find(e => e.kind === 'assistant')
  const said = lastA ? visibleText(lastA) : ''
  // Key tokens come from the block's text without the bracketed tags ([tool Bash], [Bash result: 3 lines]).
  const all = events.map(e => e.s4.replace(/^\[[^\]\n]*\]\s?/gm, '')).join('\n')
  let heavy = said ? cutAtSentence(said, 60) : ''
  const keys = keyTokens(all, 8, heavy)
  if (keys.length > 0) heavy += (heavy ? ' ' : '') + `Key: ${keys.join(', ')}`
  if (!heavy) heavy = tl || '(no reply text)'
  const first = sentences(said)[0] ?? ''
  const line = first ? firstWords(first, 25) + (first.split(' ').length > 25 ? ' ...' : '') : firstWords(tl, 25) || '(no reply text)'
  return { light, heavy, line }
}
