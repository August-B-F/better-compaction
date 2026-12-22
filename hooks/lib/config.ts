// Settings, read from the plugin's userConfig options with safe defaults and clamping.
// The defaults are the benchmarked ones (README, "Settings").

export type Config = {
  enabled: boolean
  /** Total size of the rebuilt history plus the messages Claude Code keeps, in tokens. */
  budgetTokens: number
  /** Who writes the tier summaries: a model, or a script with no model call. */
  summarizer: Summarizer
  /** Characters per token for size estimates. */
  charsPerToken: number
  naturalBreak: boolean
  naturalBreakPercent: number
  /**
   * Where Claude Code doesn't let a plugin compact directly (headless and SDK sessions, which is how the
   * VS Code extension runs it), compact at a natural break by sending /compact, which shows as a prompt
   * row. Off: there the plugin waits for Claude Code's own auto-compaction.
   */
  naturalBreakCommand: boolean
  /** The "where things stand" block at the end of the history (running, scheduled, not committed, asked). */
  stateBlock: boolean
  /** Its git part: git status in the repos the session edited files in. */
  stateGit: boolean
  prepareInBackground: boolean
  prepareFromPercent: number
  /**
   * How long a compaction may wait for the model to write missing summaries, when more than
   * quickCompactMax are missing. 0 never waits. What isn't ready shows as script text and the model
   * writes it right after the compaction.
   */
  compactWaitSeconds: number
  /**
   * Up to this many missing block summaries (and, separately, stretch lines) a compaction doesn't wait:
   * they show as script text for now. 0 waits whenever anything is missing, as before 0.1.8.
   */
  quickCompactMax: number
  /**
   * Skip Claude Code's own full summary: it only runs over the newest messages (for what it re-adds
   * after a compaction), and in full only when better-compaction fails.
   */
  skipBuiltinSummary: boolean
  bashTrim: boolean
  bashTrimChars: number
  cacheDir: string
  retentionDays: number
  /** The recall tool: search every earlier conversation on this machine. */
  recall: boolean
  /** Test switch: make a compaction fail at a chosen step (never set this in normal use). */
  debugForceFallback: string
}

export const SUMMARIZERS = ['sonnet', 'haiku', 'script'] as const
export type Summarizer = (typeof SUMMARIZERS)[number]

/** Model ids behind the summariser names. */
export const SUMMARY_MODEL: Record<Exclude<Summarizer, 'script'>, string> = {
  sonnet: 'claude-sonnet-5-6',
  haiku: 'claude-haiku-5-5',
}
/** Thinking effort per model. Sonnet 5.6 was tested on low (same recall as Sonnet 5.5, fewer wrong facts). */
export const SUMMARY_EFFORT: Record<string, 'low' | 'medium'> = { 'claude-sonnet-5-6': 'low' }
export const FORCE_STEPS = ['off', 'prepare', 'layout', 'timeout', 'overrun', 'throw-after-core'] as const

export const DEFAULTS: Config = {
  enabled: true,
  budgetTokens: 45000,
  summarizer: 'sonnet',
  charsPerToken: 2.4,
  naturalBreak: true,
  naturalBreakPercent: 90,
  naturalBreakCommand: true,
  stateBlock: true,
  stateGit: true,
  prepareInBackground: true,
  prepareFromPercent: 50,
  compactWaitSeconds: 120,
  quickCompactMax: 1,
  skipBuiltinSummary: true,
  bashTrim: true,
  bashTrimChars: 10000,
  cacheDir: '',
  retentionDays: 30,
  recall: true,
  debugForceFallback: 'off',
}

function num(v: unknown, def: number, lo: number, hi: number): number {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN
  if (!Number.isFinite(n)) return def
  return Math.min(hi, Math.max(lo, n))
}

function bool(v: unknown, def: boolean): boolean {
  if (typeof v === 'boolean') return v
  if (v === 'true') return true
  if (v === 'false') return false
  return def
}

function oneOf<T extends string>(v: unknown, list: readonly T[], def: T): T {
  return typeof v === 'string' && (list as readonly string[]).includes(v) ? (v as T) : def
}

export function readConfig(options: Readonly<Record<string, unknown>> | undefined): Config {
  const o = options ?? {}
  return {
    enabled: bool(o.enabled, DEFAULTS.enabled),
    budgetTokens: Math.round(num(o.budgetTokens, DEFAULTS.budgetTokens, 15000, 400000)),
    summarizer: oneOf(o.summarizer, SUMMARIZERS, DEFAULTS.summarizer),
    charsPerToken: num(o.charsPerToken, DEFAULTS.charsPerToken, 1.5, 5),
    naturalBreak: bool(o.naturalBreak, DEFAULTS.naturalBreak),
    naturalBreakPercent: num(o.naturalBreakPercent, DEFAULTS.naturalBreakPercent, 10, 100),
    naturalBreakCommand: bool(o.naturalBreakCommand, DEFAULTS.naturalBreakCommand),
    stateBlock: bool(o.stateBlock, DEFAULTS.stateBlock),
    stateGit: bool(o.stateGit, DEFAULTS.stateGit),
    prepareInBackground: bool(o.prepareInBackground, DEFAULTS.prepareInBackground),
    prepareFromPercent: num(o.prepareFromPercent, DEFAULTS.prepareFromPercent, 0, 100),
    compactWaitSeconds: num(o.compactWaitSeconds, DEFAULTS.compactWaitSeconds, 0, 600),
    quickCompactMax: Math.round(num(o.quickCompactMax, DEFAULTS.quickCompactMax, 0, 1000)),
    skipBuiltinSummary: bool(o.skipBuiltinSummary, DEFAULTS.skipBuiltinSummary),
    bashTrim: bool(o.bashTrim, DEFAULTS.bashTrim),
    bashTrimChars: Math.round(num(o.bashTrimChars, DEFAULTS.bashTrimChars, 2000, 1000000)),
    cacheDir: typeof o.cacheDir === 'string' ? o.cacheDir.trim() : '',
    retentionDays: num(o.retentionDays, DEFAULTS.retentionDays, 1, 3650),
    recall: bool(o.recall, DEFAULTS.recall),
    debugForceFallback: oneOf(o.debugForceFallback, FORCE_STEPS, 'off'),
  }
}
