// Text helpers: ports of the benchmarked reference (round-2 eval: ctxlib.py and layouts.py).
// Lengths are JavaScript string lengths; the reference counted Python code points, which only
// differs for characters outside the Basic Multilingual Plane.

export const ERR_RE = /error|exception|fail|denied|not found|traceback|cannot|invalid|refused|timed out/i

/** Python's str.strip() for the common whitespace set. */
export function strip(s: string): string {
  return s.replace(/^[\s\u0085]+|[\s\u0085]+$/g, '')
}

/** Python's str.splitlines(). */
export function splitLines(s: string): string[] {
  if (s === '') return []
  const parts = s.split(/\r\n|[\n\r\v\f\x1c\x1d\x1e\x85\u2028\u2029]/)
  if (parts.length > 0 && parts[parts.length - 1] === '' && /[\n\r\v\f\x1c\x1d\x1e\x85\u2028\u2029]$/.test(s)) parts.pop()
  return parts
}

/** Head 60% and tail 40% with a marker, as ctxlib.cap_text. */
export function capText(s: string, limit: number): string {
  if (s.length <= limit) return s
  const h = Math.floor(limit * 0.6)
  const t = limit - h
  return s.slice(0, h) + `\n...[${s.length - limit} chars cut]...\n` + s.slice(s.length - t)
}

/** Python repr() of a string, close enough for one-line tool inputs. */
export function pyRepr(v: unknown): string {
  if (typeof v !== 'string') return pyJson(v)
  const q = v.includes("'") && !v.includes('"') ? '"' : "'"
  let out = ''
  for (const ch of v) {
    if (ch === '\\') out += '\\\\'
    else if (ch === q) out += '\\' + q
    else if (ch === '\n') out += '\\n'
    else if (ch === '\r') out += '\\r'
    else if (ch === '\t') out += '\\t'
    else if (ch < ' ' || ch === '\x7f') out += '\\x' + ch.charCodeAt(0).toString(16).padStart(2, '0')
    else out += ch
  }
  return q + out + q
}

/** Python json.dumps(v, ensure_ascii=False): default separators ', ' and ': '. */
export function pyJson(v: unknown): string {
  if (v === null || v === undefined) return 'null'
  if (typeof v === 'string') return JSON.stringify(v)
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : 'NaN'
  if (typeof v === 'boolean') return v ? 'true' : 'false'
  if (Array.isArray(v)) return '[' + v.map(pyJson).join(', ') + ']'
  if (typeof v === 'object') {
    return '{' + Object.entries(v as Record<string, unknown>).map(([k, x]) => JSON.stringify(k) + ': ' + pyJson(x)).join(', ') + '}'
  }
  return JSON.stringify(String(v))
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : v === undefined || v === null ? '' : String(v)
}

/** One-line rendering of a tool input (ctxlib.short_input). */
export function shortInput(name: string, inp: unknown, limit = 300): string {
  if (inp === null || typeof inp !== 'object' || Array.isArray(inp)) return pyJson(inp).slice(0, limit)
  const o = inp as Record<string, unknown>
  if (name === 'Bash' || name === 'PowerShell') {
    let s = str(o.command)
    const desc = o.description
    if (s.length > limit) s = s.slice(0, limit - 40) + ` ...[+${s.length - limit + 40} chars]`
    return s + (desc ? `  # ${str(desc)}` : '')
  }
  if (name === 'Read') {
    const extra = ['offset', 'limit'].filter(k => k in o).map(k => ` ${k}=${str(o[k])}`).join('')
    return str(o.file_path) + extra
  }
  if (name === 'Write') return `${str(o.file_path)} (${str(o.content).length} chars written)`
  if (name === 'Edit' || name === 'MultiEdit') {
    const a = str(o.old_string)
    const b = str(o.new_string)
    return `${str(o.file_path)} (replace ${a.length} chars with ${b.length} chars: ${pyRepr(b.slice(0, 120))})`
  }
  if (name === 'Grep' || name === 'Glob') {
    return ['pattern', 'path', 'glob', 'output_mode'].filter(k => k in o).map(k => `${k}=${pyRepr(o[k])}`).join(' ')
  }
  if (name === 'Agent' || name === 'Task') {
    const p = str(o.prompt)
    return `[${str(o.subagent_type)}] ${str(o.description)}: ${p.slice(0, limit)}` + (p.length > limit ? ' ...' : '')
  }
  if (name === 'WebSearch') return str(o.query)
  if (name === 'WebFetch') return str(o.url) + ' | ' + str(o.prompt).slice(0, 150)
  const s = pyJson(o)
  return s.length <= limit ? s : s.slice(0, limit) + ' ...'
}

/** Fuller rendering of a tool input for the summariser's raw block (ctxlib.full_input). */
export function fullInput(name: string, inp: unknown, limit = 6000): string {
  let s: string
  const o = inp !== null && typeof inp === 'object' && !Array.isArray(inp) ? (inp as Record<string, unknown>) : undefined
  if (o && (name === 'Bash' || name === 'PowerShell')) {
    s = str(o.command)
    if (o.description) s += `\n# description: ${str(o.description)}`
  } else if (o && name === 'Write') {
    s = `file_path: ${str(o.file_path)}\n${str(o.content)}`
  } else if (o && name === 'Edit') {
    s = `file_path: ${str(o.file_path)}\nold: ${str(o.old_string)}\nnew: ${str(o.new_string)}`
  } else {
    s = pyJson(inp)
  }
  if (s.length > limit) {
    const half = Math.floor(limit / 2)
    s = s.slice(0, half) + `\n...[${s.length - limit} chars cut]...\n` + s.slice(s.length - half)
  }
  return s
}

const img = (n: number): string => (n ? ` +${n} image(s)` : '')

/**
 * The round-1 "firstlast" stub for a tool result (layouts.stub_firstlast): tool, size, line count, first
 * 2 and last 2 lines; for an error, the first error-looking line and the last line.
 */
export function stubFirstLast(name: string, text: string, isError: boolean, nImages = 0): string {
  const t = strip(text)
  const lines = splitLines(t).map(strip).filter(l => l !== '')
  if (isError) {
    const el = lines.find(l => ERR_RE.test(l)) ?? lines[0] ?? ''
    const lastLine = lines[lines.length - 1] ?? ''
    const last = lines.length > 1 && lastLine !== el ? lastLine.slice(0, 150) : ''
    return `[${name} ERROR, ${t.length} chars${img(nImages)}] ${el.slice(0, 220)}` + (last ? ` ... ${last}` : '')
  }
  if (t.length <= 300) return t ? `[${name} result${img(nImages)}] ${t}` : `[${name} result${img(nImages)}: empty]`
  const head = lines.slice(0, 2).map(l => l.slice(0, 150)).join(' | ')
  const tail = lines.length > 3 ? lines.slice(-2).map(l => l.slice(0, 150)).join(' | ') : ''
  return `[${name} result: ${t.length} chars, ${lines.length} lines${img(nImages)}] ${head}` + (tail ? ` ... ${tail}` : '')
}

/** Rough token estimate: characters over the configured characters-per-token. */
export function estTokens(s: string | number, charsPerToken: number): number {
  const n = typeof s === 'number' ? s : s.length
  return Math.floor(n / charsPerToken)
}

// ---------------------------------------------------------------------------------------------
// Times (local, as the user saw them) and the user's own words

const pad2 = (n: number): string => String(n).padStart(2, '0')

/** 'YYYY-MM-DD HH:MM' in local time. */
export function fmtTime(ms: number): string {
  const d = new Date(ms)
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

/** A time range: 'YYYY-MM-DD HH:MM to HH:MM' within one day, else both in full. */
export function fmtRange(a: number, b: number): string {
  const x = fmtTime(a)
  const y = fmtTime(b)
  if (x === y) return x
  return x.slice(0, 10) === y.slice(0, 10) ? `${x} to ${y.slice(11)}` : `${x} to ${y}`
}

/** The local offset from UTC at `ms`, as '+01:00'. */
export function utcOffset(ms: number): string {
  const off = -new Date(ms).getTimezoneOffset()
  const s = off < 0 ? '-' : '+'
  const a = Math.abs(off)
  return `${s}${pad2(Math.floor(a / 60))}:${pad2(a % 60)}`
}

/** An ISO timestamp as milliseconds, or undefined. */
export function parseTs(v: unknown): number | undefined {
  if (typeof v !== 'string' || v === '') return undefined
  const t = Date.parse(v)
  return Number.isFinite(t) ? t : undefined
}

const PASTE_RE = /(<pasted_content(?:\s+id="[^"]*")?>)([\s\S]*?)(<\/pasted_content(?:\s+id="[^"]*")?>)/g
/** Pasted text longer than this is shortened (start and end kept); the user's own typing never is. */
export const PASTE_MAX = 1000

/**
 * The user's message as the history shows it: everything they typed, whole. Only text inside
 * <pasted_content> blocks over PASTE_MAX characters is shortened, to its start and end.
 */
export function userShown(text: string): string {
  if (!text.includes('<pasted_content')) return text
  return text.replace(PASTE_RE, (all, open: string, body: string, close: string) => {
    if (body.length <= PASTE_MAX) return all
    const head = body.slice(0, 600)
    const tail = body.slice(body.length - 250)
    return `${open}${head}\n...[${body.length - 850} chars of pasted text cut]...\n${tail}${close}`
  })
}
