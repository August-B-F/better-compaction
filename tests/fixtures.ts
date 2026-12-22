// Test helpers: a synthetic transcript and a small in-memory world standing in for the engine.

import type { On, SessionCompactResult, SessionMessage, SessionUsage, SessionInfo, FsStat, FsEntry } from 'claude-code'
import { mock, type Engine, type MockClock } from 'claude-code/testing'

export const TPATH = '/t/session.jsonl'
export const DATA = '/data'

type Row = Record<string, unknown>

/** Builds transcript rows (JSONL) and the matching SessionMessages (handle = row uuid). */
export class TranscriptBuilder {
  rows: Row[] = []
  messages: SessionMessage[] = []
  private last: string | null = null
  private n = 0
  /** Row time: each row is a minute after the one before. */
  clock = Date.parse('2026-01-01T09:00:00Z')

  private id(): string {
    this.n++
    return `u${String(this.n).padStart(4, '0')}`
  }

  private push(row: Row, msg?: SessionMessage): string {
    const uuid = this.id()
    this.clock += 60_000
    this.rows.push({ ...row, uuid, parentUuid: this.last, sessionId: 's', timestamp: new Date(this.clock).toISOString() })
    this.last = uuid
    if (msg) this.messages.push({ ...msg, handle: uuid })
    return uuid
  }

  user(text: string): string {
    return this.push({ type: 'user', message: { role: 'user', content: text } }, { role: 'user', text, toolUses: [] })
  }

  /**
   * Several calls made in one message, as Claude Code writes them: a row per call, each linked to the one
   * before, and a row per result linked to its own call. The conversation goes on from the result written
   * last, so the other results (and maybe calls) sit beside the chain. `order`: which result comes when.
   */
  parallel(calls: { id: string; name: string; input: Record<string, unknown>; result: string }[], order = calls.map((_, i) => i)): void {
    const mid = `msg_${this.n}`
    const callRow: string[] = []
    for (const c of calls) callRow.push(this.push({ type: 'assistant', message: { id: mid, role: 'assistant', content: [{ type: 'tool_use', id: c.id, name: c.name, input: c.input }] } }))
    for (const i of order) {
      this.last = callRow[i] as string
      this.push({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: calls[i]?.id, content: calls[i]?.result }] } })
    }
  }

  assistant(text: string, tools: { id: string; name: string; input: Record<string, unknown> }[] = []): string {
    const content: unknown[] = []
    if (text) content.push({ type: 'text', text })
    for (const t of tools) content.push({ type: 'tool_use', id: t.id, name: t.name, input: t.input })
    return this.push({ type: 'assistant', message: { role: 'assistant', content } }, {
      role: 'assistant',
      text,
      toolUses: tools.map(t => ({ tool_use_id: t.id, tool: t.name, input: t.input })) as never,
    })
  }

  result(id: string, text: string, isError = false): string {
    return this.push(
      { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: text, is_error: isError }] } },
      { role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: id, text, isError }] as never },
    )
  }

  /** A turn: user asks, assistant runs one Bash call and answers. */
  turn(i: number, userText: string, reply: string): void {
    this.user(userText)
    this.assistant(`Running a check for request ${i}.`, [{ id: `tool${i}`, name: 'Bash', input: { command: `echo check-${i}` } }])
    this.result(`tool${i}`, `check-${i} ok\n`.repeat(3))
    this.assistant(reply)
  }

  /** A compaction boundary, then the compaction's own summary row (skipped by the parser). */
  boundary(summary: string): void {
    const parent = this.last
    const uuid = this.id()
    this.rows.push({ type: 'system', subtype: 'compact_boundary', uuid, parentUuid: null, logicalParentUuid: parent, content: 'Conversation compacted' })
    this.last = uuid
    this.messages = []
    this.push({ type: 'user', isCompactSummary: true, message: { role: 'user', content: summary } }, { role: 'user', text: summary, toolUses: [] })
  }

  /** Re-writes rows as copies with new uuids (what a compaction does with the messages it keeps). */
  copyKept(uuids: string[]): void {
    for (const u of uuids) {
      const r = this.rows.find(x => x.uuid === u) as Row
      const msg = r.message as { role: string; content: unknown }
      if (r.type === 'user') {
        const c = msg.content
        if (typeof c === 'string') this.user(c)
        else {
          const tr = (c as { tool_use_id: string; content: string; is_error: boolean }[])[0] as { tool_use_id: string; content: string; is_error: boolean }
          this.result(tr.tool_use_id, tr.content, tr.is_error)
        }
      } else {
        const content = msg.content as { type: string; text?: string; id?: string; name?: string; input?: Record<string, unknown> }[]
        const text = content.filter(b => b.type === 'text').map(b => b.text ?? '').join('\n')
        const tools = content.filter(b => b.type === 'tool_use').map(b => ({ id: b.id as string, name: b.name as string, input: b.input ?? {} }))
        this.assistant(text, tools)
      }
    }
  }

  jsonl(): string {
    // Some bookkeeping lines the parser must skip without trouble.
    const noise = JSON.stringify({ type: 'api-request-blob', data: 'x'.repeat(50) })
    return this.rows.map(r => JSON.stringify(r)).join('\n') + '\n' + noise + '\n'
  }
}

export function utf8(s: string): Uint8Array {
  return new TextEncoder().encode(s)
}

export function toB64(b: Uint8Array): string {
  let bin = ''
  for (let i = 0; i < b.length; i += 8192) bin += String.fromCharCode(...b.subarray(i, i + 8192))
  return btoa(bin)
}

export type World = { files: Map<string, string>; toasts: string[]; prompts: { system: string; prompt: string; model: string }[]; clock?: MockClock }

export type WorldOptions = {
  files?: Record<string, string>
  tokens?: number
  threshold?: number
  /** Answers a model call; default: '=== BLOCK n ===' sections naming the tier and block. */
  model?: (system: string, prompt: string) => string | undefined
  scratchpad?: string
  /** CLAUDE_PLUGIN_ROOT, when a test needs the plugin's own folder. */
  pluginRoot?: string
}

export function defaultModel(system: string, prompt: string): string {
  const tier = system.startsWith('You clean up') ? 'LIGHT' : system.includes('at most 60 words') ? 'HEAVY' : 'LINE'
  const ns = [...prompt.matchAll(/=== BLOCK (\d+) ===/g)].map(m => Number(m[1]))
  const uniq = [...new Set(ns)]
  return uniq.map(n => `=== BLOCK ${n} ===\n${tier} summary of block ${n}.`).join('\n\n')
}

/** Paths as the plugin wrote them: the engine hands hooks resolved paths (on Windows, `C:\\data\\x`). */
export function norm(p: string): string {
  return p.replace(/\\/g, '/').replace(/^[A-Za-z]:/, '')
}

/** Stubs every engine call the plugin makes, over an in-memory file system. */
export function world(on: On, o: WorldOptions = {}): World {
  const files = new Map<string, string>(Object.entries(o.files ?? {}))
  const w: World = { files, toasts: [], prompts: [] }
  on('session.id', () => ({ value: 'sess-1' }))
  on('session.info', () => ({
    value: { transcriptPath: TPATH, platform: 'linux', state: { status: 'idle' }, ...(o.scratchpad ? { scratchpadDir: o.scratchpad } : {}) } as SessionInfo,
  }))
  on('process.hookEnv', () => ({ value: { CLAUDE_PLUGIN_DATA: DATA, ...(o.pluginRoot ? { CLAUDE_PLUGIN_ROOT: o.pluginRoot } : {}) } }))
  on('fs.stat', (_, e) => {
    const t = files.get(norm(e.path))
    if (t === undefined) return { deny: `stat ${e.path} failed: ENOENT` }
    return { value: { kind: 'file', size: utf8(t).length, mtimeMs: 1, isLink: false, version: 1 } as FsStat }
  })
  on('fs.read', (_, e) => {
    const t = files.get(norm(e.path))
    if (t === undefined) return { deny: `read ${e.path} failed: ENOENT` }
    if (e.as === 'bytes') {
      const off = e.offset ?? 0
      const b = utf8(t).subarray(off, off + (e.length ?? 4194304))
      return { value: { base64: toB64(b) } }
    }
    return { value: t }
  })
  const versions = new Map<string, number>()
  on('fs.write', (_, e) => {
    const k = norm(e.path)
    const v = files.has(k) ? (versions.get(k) ?? 1) : 0
    if (e.ifVersion !== undefined && e.ifVersion !== v) return { value: { isSet: false, version: v } }
    files.set(k, e.text)
    versions.set(k, v + 1)
    return { value: e.ifVersion !== undefined ? { isSet: true, version: v + 1 } : undefined }
  })
  on('fs.remove', (_, e) => {
    const k = norm(e.path)
    if (!files.has(k)) return e.ifVersion !== undefined ? { value: { isDeleted: e.ifVersion === 0, version: 0 } } : { deny: `remove ${e.path} failed: ENOENT` }
    const v = versions.get(k) ?? 1
    if (e.ifVersion !== undefined && e.ifVersion !== v) return { value: { isDeleted: false, version: v } }
    files.delete(k)
    versions.delete(k)
    return { value: e.ifVersion !== undefined ? { isDeleted: true, version: 0 } : undefined }
  })
  on('fs.list', (_, e) => {
    const pre = norm(e.path).replace(/\/+$/, '') + '/'
    const seen = new Map<string, FsEntry>()
    for (const k of files.keys()) {
      if (!k.startsWith(pre)) continue
      const rest = k.slice(pre.length)
      const name = rest.split('/')[0] as string
      const isDir = rest.includes('/')
      seen.set(name, { name, kind: isDir ? 'dir' : 'file', size: isDir ? 0 : utf8(files.get(k) as string).length, mtimeMs: 1, isLink: false })
    }
    if (seen.size === 0) return { deny: `list ${e.path} failed: ENOENT` }
    return { value: [...seen.values()] }
  })
  on('ui.toast', (_, e) => {
    w.toasts.push(String((e as { text?: unknown }).text ?? ''))
    return { value: undefined }
  })
  on('session.usage', () => ({
    value: {
      startedAt: 0,
      context: {
        tokens: o.tokens ?? 300000,
        window: 1000000,
        breakdown: { totalTokens: o.tokens ?? 300000, rawMaxTokens: 1000000, autoCompactThreshold: o.threshold ?? 367000, isAutoCompactEnabled: true },
      },
      rateLimits: [],
    } as unknown as SessionUsage,
  }))
  on('model.complete', (_, e) => {
    w.prompts.push({ system: String(e.system ?? ''), prompt: String(e.prompt), model: String(e.model) })
    const text = (o.model ?? defaultModel)(String(e.system ?? ''), String(e.prompt))
    const usage = { input_tokens: 100, output_tokens: 20, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }
    return { value: text === undefined ? { isAnswered: false as const, reason: 'empty-reply' as const, usage } : { isAnswered: true as const, text, usage } }
  })
  w.clock = mock.clock(on)
  mock.store(on)
  return w
}

/** A long session: `turns` request/answer turns; short requests, long answers. */
export function longSession(turns: number, userChars = 200, replyChars = 1500): TranscriptBuilder {
  const tb = new TranscriptBuilder()
  for (let i = 1; i <= turns; i++) {
    const ask = `Request ${i}: please handle item ${i}. ` + `Detail ${i} `.repeat(Math.max(1, Math.floor(userChars / 10)))
    const reply = `Done with request ${i}. The result for item ${i} is value-${i * 7}. ` + `Note ${i} `.repeat(Math.max(1, Math.floor(replyChars / 8)))
    tb.turn(i, ask, reply)
  }
  return tb
}

/** Core's compaction stand-in: its summary first, then the last `keep` messages it was given. */
export function coreLike(keep: number): (e: { messages: readonly SessionMessage[] }) => { messages: SessionMessage[]; tokensBefore: number } {
  return e => ({
    messages: [
      { role: 'user', text: 'This session is being continued from a previous conversation that ran out of context. CORE SUMMARY', toolUses: [], handle: 'core-summary' },
      ...(keep > 0 ? e.messages.slice(-keep) : []),
    ],
    tokensBefore: 123456,
  })
}

/**
 * A compaction as the model reads it afterwards: the first message is stored the way a session stores
 * core's summary row (session.append, door compaction), so the plugin's swap shows in its text. A
 * swapped row comes back as a message without a handle, as the model reads it.
 */
export async function compactSeen($: Engine, args: Parameters<Engine['session']['compact']>[0]): Promise<SessionCompactResult> {
  const r = await $.session.compact(args)
  const first = r.messages?.[0]
  if (r.skip !== undefined || first === undefined || first.handle === undefined) return r
  const got = await $.session.append({
    message: { type: 'user', role: 'user', content: [{ type: 'text', text: first.text }] },
    door: 'compaction',
    origin: { kind: 'engine' },
    uuid: `row-${first.handle}`,
    ...(args?.agentId !== undefined ? { agentId: args.agentId } : {}),
  })
  if (got.deny !== undefined) throw new Error(got.deny)
  const text = got.message.content.map(b => (b.type === 'text' ? b.text : '')).join('')
  if (text === first.text) return r
  return { ...r, messages: [{ role: 'user', text, toolUses: [] }, ...r.messages.slice(1)] }
}
