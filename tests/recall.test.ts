import { describe, expect, test } from 'claude-code/testing'
import { parseWhen, projectsDirOf, recall, terms, updateIndex, type RecallFs } from '../hooks/lib/recall'
import { toB64, utf8 } from './fixtures'

/** A plain in-memory file system with the calls recall makes, versions included. */
function memFs(init: Record<string, string>): { fs: RecallFs; files: Map<string, string> } {
  const files = new Map(Object.entries(init))
  const versions = new Map<string, number>()
  const ver = (k: string): number => (files.has(k) ? (versions.get(k) ?? 1) : 0)
  const fs = {
    read: async (path: string, o?: { as?: string; offset?: number; length?: number }) => {
      const t = files.get(path)
      if (t === undefined) throw new Error(`ENOENT ${path}`)
      if (o?.as !== 'bytes') return t
      const off = o.offset ?? 0
      return { base64: toB64(utf8(t).subarray(off, off + (o.length ?? 4194304))) }
    },
    write: async (path: string, text: string, o?: { ifVersion: number }) => {
      const v = ver(path)
      if (o !== undefined && o.ifVersion !== v) return { isSet: false, version: v }
      files.set(path, text)
      versions.set(path, v + 1)
      return o !== undefined ? { isSet: true, version: v + 1 } : undefined
    },
    remove: async (path: string, o?: { ifVersion: number }) => {
      const v = ver(path)
      if (v === 0) {
        if (o !== undefined) return { isDeleted: o.ifVersion === 0, version: 0 }
        throw new Error(`ENOENT ${path}`)
      }
      if (o !== undefined && o.ifVersion !== v) return { isDeleted: false, version: v }
      files.delete(path)
      versions.delete(path)
      return o !== undefined ? { isDeleted: true, version: 0 } : undefined
    },
    list: async (path: string) => {
      const pre = path.replace(/\/+$/, '') + '/'
      const seen = new Map<string, { name: string; kind: 'file' | 'dir'; size: number; mtimeMs: number; isLink: boolean }>()
      for (const [k, t] of files) {
        if (!k.startsWith(pre)) continue
        const rest = k.slice(pre.length)
        const name = rest.split('/')[0] as string
        const isDir = rest.includes('/')
        seen.set(name, { name, kind: isDir ? 'dir' : 'file', size: isDir ? 0 : utf8(t).length, mtimeMs: 1, isLink: false })
      }
      if (seen.size === 0) throw new Error(`ENOENT ${path}`)
      return [...seen.values()]
    },
  }
  return { fs: fs as unknown as RecallFs, files }
}

const DIR = '/data/recall'
const P = '/p'
const S1 = '/p/projA/11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa.jsonl'
const S2 = '/p/projB/22222222-bbbb-4bbb-8bbb-bbbbbbbbbbbb.jsonl'
const SUB = '/p/projA/11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa/subagents/agent-x.jsonl'

let n = 0
function row(type: 'user' | 'assistant', text: string, t: string, extra: Record<string, unknown> = {}): string {
  n++
  const content = type === 'assistant' ? [{ type: 'text', text }] : text
  return JSON.stringify({ parentUuid: null, type, uuid: `r${n}`, timestamp: t, message: { role: type, content }, ...extra })
}

function transcripts(): Record<string, string> {
  return {
    [S1]: [
      row('user', 'Lets talk about the snowball idea for the portfolio', '2026-11-20T10:00:00Z'),
      row('assistant', 'The snowball idea compounds small wins. I logged it as ID42.', '2026-11-20T10:01:00Z'),
      JSON.stringify({ type: 'custom-title', customTitle: 'Portfolio chat', sessionId: 's1' }),
      JSON.stringify({ type: 'api-request-shape', body: 'snowball '.repeat(50) }),
      row('user', 'Also what about the dip trade?', '2026-11-21T09:00:00Z'),
      row('assistant', 'Dip trade nets about 1% per trade. It needs bids under the close.', '2026-11-21T09:01:00Z'),
    ].join('\n') + '\n',
    [S2]: [
      row('user', 'Fix the minecraft chunk loader', '2026-12-10T12:00:00Z'),
      row('assistant', 'Fixed the chunk loader, the Snowball biome too.', '2026-12-10T12:05:00Z'),
      row('user', 'a snowball inside a subagent', '2026-12-10T12:06:00Z', { isSidechain: true }),
      row('user', 'This session is being continued. snowball in the old summary', '2026-12-10T12:07:00Z', { isCompactSummary: true }),
      row('user', '[[compacted-history:v1]] snowball in the rebuilt history', '2026-12-10T12:07:00Z'),
    ].join('\n') + '\n',
    [SUB]: row('user', 'snowball in a subagent file', '2026-12-10T12:08:00Z') + '\n',
  }
}

const hits = (out: string): string[] => out.split('\n').filter(l => /^[0-9a-f]{8}\.\d+\.\d+ /.test(l))

describe('recall', () => {
  test('indexes the top-level transcripts and finds words in any case, oldest first', async () => {
    const { fs } = memFs(transcripts())
    const u = await updateIndex(fs, DIR, P)
    expect(u.isDone).toBe(true)
    expect(u.files).toBe(2)
    const out = await recall(fs, DIR, { query: 'SNOWBALL' }, 'other', '')
    const h = hits(out)
    // Two from S1 (user and assistant), one from S2. Subagents, sidechains and summaries are left out.
    expect(h.length).toBe(3)
    expect(h[0]).toContain('user: Lets talk about the snowball idea')
    expect(h[2]).toContain('assistant: Fixed the chunk loader, the Snowball biome too.')
    expect(out).toContain('11111111 = Portfolio chat')
    expect(out).toContain('22222222 = projB')
  })

  test('who, phrases in quotes and this session only', async () => {
    const { fs } = memFs(transcripts())
    await updateIndex(fs, DIR, P)
    expect(hits(await recall(fs, DIR, { query: 'snowball', who: 'user' }, 'x', '')).length).toBe(1)
    expect(hits(await recall(fs, DIR, { query: '"snowball idea"' }, 'x', '')).length).toBe(2)
    expect(hits(await recall(fs, DIR, { query: '"idea snowball"' }, 'x', '')).length).toBe(0)
    expect(hits(await recall(fs, DIR, { query: 'snowball', scope: 'this' }, '22222222-bbbb-4bbb-8bbb-bbbbbbbbbbbb', '')).length).toBe(1)
  })

  test('a time range with no words lists what the user asked, with the start of the reply', async () => {
    const { fs } = memFs(transcripts())
    await updateIndex(fs, DIR, P)
    const out = await recall(fs, DIR, { since: '2026-11-21', until: '2026-11-21' }, 'x', '')
    const h = hits(out)
    expect(h.length).toBe(1)
    expect(h[0]).toContain('user: Also what about the dip trade?')
    expect(out).toContain('    assistant: Dip trade nets about 1% per trade.')
    expect(out).not.toContain('It needs bids')
  })

  test('open shows the messages around a hit', async () => {
    const { fs } = memFs(transcripts())
    await updateIndex(fs, DIR, P)
    const id = (hits(await recall(fs, DIR, { query: 'dip trade', who: 'user' }, 'x', ''))[0] as string).split(' ')[0] as string
    const out = await recall(fs, DIR, { open: id }, 'x', '')
    expect(out).toContain('>> ' + id)
    expect(out).toContain('The snowball idea compounds small wins. I logged it as ID42.')
    expect(out).toContain('It needs bids under the close.')
    expect(out).toContain(`Full transcript, with complete tool output: ${S1}`)
    expect(await recall(fs, DIR, { open: 'nonsense' }, 'x', '')).toContain('Not a hit id')
  })

  test('new lines are read from where the index stopped; a half-written last line waits', async () => {
    const { fs, files } = memFs(transcripts())
    const w = { files }
    await updateIndex(fs, DIR, P)
    const line = row('user', 'remember the pelican number 4417', '2026-12-11T08:00:00Z')
    w.files.set(S2, (w.files.get(S2) as string) + line.slice(0, 30))
    await updateIndex(fs, DIR, P)
    expect(hits(await recall(fs, DIR, { query: 'pelican' }, 'x', '')).length).toBe(0)
    w.files.set(S2, (w.files.get(S2) as string) + line.slice(30) + '\n')
    const u = await updateIndex(fs, DIR, P)
    expect(u.records).toBe(1)
    expect(hits(await recall(fs, DIR, { query: 'pelican' }, 'x', '')).length).toBe(1)
    // Nothing new: nothing read.
    expect((await updateIndex(fs, DIR, P)).read).toBe(0)
  })

  test('a time limit stops early and the next update carries on', async () => {
    const { fs } = memFs(transcripts())
    const first = await updateIndex(fs, DIR, P, { maxMs: -1 })
    expect(first.isDone).toBe(false)
    expect(first.records).toBe(0)
    const rest = await updateIndex(fs, DIR, P)
    expect(rest.isDone).toBe(true)
    expect(hits(await recall(fs, DIR, { query: 'snowball' }, 'x', '')).length).toBe(3)
  })

  test("another session's fresh lock stops an update; a stale one is broken", async () => {
    const { fs, files } = memFs(transcripts())
    const w = { files }
    w.files.set(`${DIR}/lock`, String(Date.now()))
    expect((await updateIndex(fs, DIR, P)).isLocked).toBe(true)
    w.files.set(`${DIR}/lock`, String(Date.now() - 10 * 60000))
    const u = await updateIndex(fs, DIR, P)
    expect(u.isLocked).toBe(undefined)
    expect(u.isDone).toBe(true)
    expect(w.files.has(`${DIR}/lock`)).toBe(false)
  })

  test('many small updates of one session get merged, hits still found', async () => {
    const { fs, files } = memFs(transcripts())
    const w = { files }
    await updateIndex(fs, DIR, P)
    for (let i = 0; i < 25; i++) {
      w.files.set(S1, (w.files.get(S1) as string) + row('user', `step ${i} of the walrus plan`, `2026-12-12T08:${String(i).padStart(2, '0')}:00Z`) + '\n')
      await updateIndex(fs, DIR, P)
    }
    const parts = [...w.files.keys()].filter(k => k.startsWith(`${DIR}/11111111`))
    expect(parts.length < 20).toBe(true)
    expect(hits(await recall(fs, DIR, { query: 'walrus' }, 'x', '')).length).toBe(25)
  })

  test('a big session is split into index files the engine can write (4 MiB each at most)', async () => {
    const big = Array.from({ length: 800 }, (_, i) => row('user', `otter ${i} ` + 'x'.repeat(5900), `2026-12-13T08:00:${String(i % 60).padStart(2, '0')}Z`)).join('\n') + '\n'
    const { fs, files } = memFs({ [S1]: big })
    const u = await updateIndex(fs, DIR, P)
    expect(u.isDone).toBe(true)
    const parts = [...files.entries()].filter(([k]) => k.startsWith(`${DIR}/11111111`))
    expect(parts.length >= 2).toBe(true)
    expect(parts.every(([, t]) => utf8(t).length <= 3 * 1024 * 1024)).toBe(true)
    const out = await recall(fs, DIR, { query: 'otter' }, 'x', '')
    expect(out).toContain('800 hit(s)')
    expect(hits(await recall(fs, DIR, { query: '"otter 799 "' }, 'x', '')).length).toBe(1)
  })

  test('a forked session repeats its parent: each message shows once', async () => {
    const t = transcripts()
    const { fs } = memFs({ ...t, '/p/projA/33333333-cccc-4ccc-8ccc-cccccccccccc.jsonl': t[S1] as string })
    await updateIndex(fs, DIR, P)
    expect(hits(await recall(fs, DIR, { query: 'snowball' }, 'x', '')).length).toBe(3)
  })

  test('helpers', () => {
    const now = Date.parse('2026-12-17T12:00:00Z')
    expect(parseWhen('3d', now)).toBe('2026-12-14T12:00:00.000Z')
    expect(parseWhen('2w', now)).toBe('2026-12-03T12:00:00.000Z')
    expect(parseWhen('nonsense', now)).toBe(undefined)
    expect(terms('dip "chunk loader" Snowball')).toEqual(['dip', 'chunk loader', 'snowball'])
    expect(projectsDirOf('C:\\Users\\a\\.claude\\projects\\C--dev-x\\abc.jsonl')).toBe('C:/Users/a/.claude/projects')
    expect(recall).toBeDefined()
  })
})
