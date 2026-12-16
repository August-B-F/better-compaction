import { describe, expect, test } from 'claude-code/testing'
import type { SessionMessage } from 'claude-code'
import { buildStretches, MARKER, Transcript } from '../hooks/lib/transcript'
import { makeBlocks } from '../hooks/lib/blocks'
import { DEFAULTS } from '../hooks/lib/config'
import { keyOf, newSess } from '../hooks/lib/engine'
import { HEAVY_SYS, LIGHT_SYS, LINE_SYS } from '../hooks/lib/summaries'
import { cacheGet, newCache } from '../hooks/lib/cache'
import { compactSeen, coreLike, DATA, defaultModel, longSession, TPATH, TranscriptBuilder, world } from './fixtures'

const OPTS = { budgetTokens: 15000, skipBuiltinSummary: false }

function logRows(files: Map<string, string>): Record<string, unknown>[] {
  const t = files.get(`${DATA}/logs/sess-1.jsonl`) ?? ''
  return t.split('\n').filter(Boolean).map(l => JSON.parse(l) as Record<string, unknown>)
}

describe('compaction', () => {
  test("core's summary row stays (it shows collapsed) and gets the history once, as it is stored", { options: OPTS }, async ($, on) => {
    const tb = longSession(30)
    world(on, { files: { [TPATH]: tb.jsonl() } })
    on('session.compact', (_, e) => coreLike(2)(e))
    const r = await $.session.compact({ trigger: 'auto', messages: tb.messages })
    if (r.skip !== undefined) throw new Error(r.skip)
    const first = r.messages[0] as SessionMessage
    expect(first.handle).toBe('core-summary')
    expect(first.text).toContain('CORE SUMMARY')
    const row = { message: { type: 'user' as const, role: 'user' as const, content: [{ type: 'text' as const, text: first.text }] }, door: 'compaction' as const, origin: { kind: 'engine' as const }, uuid: 'row-1' }
    const textOf = (x: Awaited<ReturnType<typeof $.session.append>>): string => (x.message?.content ?? []).map(b => (b.type === 'text' ? b.text : '')).join('')
    const notice = await $.session.append({ ...row, message: { ...row.message, content: [{ type: 'text', text: '<local-command-stdout>Compacted</local-command-stdout>' }] }, uuid: 'row-0' })
    expect(textOf(notice)).toBe('<local-command-stdout>Compacted</local-command-stdout>')
    const stored = textOf(await $.session.append(row))
    expect(stored.startsWith(MARKER + '\n')).toBe(true)
    expect(stored).not.toContain('CORE SUMMARY')
    expect(stored).toContain('Do not acknowledge this summary')
    expect(textOf(await $.session.append({ ...row, uuid: 'row-2' }))).toContain('CORE SUMMARY')
  })

  test('a summary row that never gets stored is reported', { options: OPTS }, async ($, on) => {
    const tb = longSession(30)
    const w = world(on, { files: { [TPATH]: tb.jsonl() } })
    on('session.compact', (_, e) => coreLike(2)(e))
    await $.session.compact({ trigger: 'auto', messages: tb.messages })
    expect(w.toasts.some(t => t.includes("didn't reach"))).toBe(false)
    await w.clock?.advance(21000)
    expect(w.toasts.some(t => t.includes("didn't reach"))).toBe(true)
    expect(logRows(w.files).some(x => x.event === 'swap-missed')).toBe(true)
  })

  test('core summary is replaced by the rebuilt history; kept messages stay with their handles', { options: OPTS }, async ($, on) => {
    const tb = longSession(30)
    const w = world(on, { files: { [TPATH]: tb.jsonl() } })
    on('session.compact', (_, e) => coreLike(2)(e))
    const r = await compactSeen($, { trigger: 'auto', messages: tb.messages })
    if (r.skip !== undefined) throw new Error(r.skip)
    const first = r.messages[0] as SessionMessage
    expect(first.handle).toBe(undefined)
    expect(first.text.startsWith(MARKER + '\n')).toBe(true)
    expect(first.text).toContain('=== EARLIER IN THIS SESSION (compacted) ===')
    expect(first.text).toContain('(summary) ---\nLIGHT summary of block')
    expect(first.text).toContain('(cleaned log: user and assistant text verbatim, tool output as stubs) ---')
    expect(first.text).toContain(`read the full transcript at: ${TPATH}`)
    expect(first.text).not.toContain('CORE SUMMARY')
    // Request 1 is old: one-line or short, with the user's words kept.
    expect(first.text).toContain('USER (verbatim): Request 1: please handle item 1.')
    expect(r.messages.slice(1).map(m => m.handle)).toEqual(tb.messages.slice(-2).map(m => m.handle))
    expect(r.messages.length).toBe(3)
    // The newest request before the kept messages is in the cleaned log, word for word.
    expect(first.text).toContain('Request 30: please handle item 30.')
    expect(Math.floor(first.text.length / 2.4) < 15000).toBe(true)
    expect(w.prompts.length > 0).toBe(true)
    expect(w.prompts.every(p => p.model === 'claude-sonnet-5-5')).toBe(true)
    const log = logRows(w.files).find(x => x.event === 'compact')
    expect(log?.cutBy).toBe('handle')
    expect([...w.files.keys()].some(k => k.startsWith(`${DATA}/summaries/`))).toBe(true)
  })

  test('summaries are reused at the next compaction', { options: OPTS }, async ($, on) => {
    const tb = longSession(30)
    const w = world(on, { files: { [TPATH]: tb.jsonl() } })
    on('session.compact', (_, e) => coreLike(2)(e))
    await compactSeen($, { trigger: 'auto', messages: tb.messages })
    const n = w.prompts.length
    const r = await compactSeen($, { trigger: 'manual', messages: tb.messages })
    expect(w.prompts.length).toBe(n)
    expect(r.messages?.[0]?.text.startsWith(MARKER)).toBe(true)
  })

  test('a cached summary is read back from disk', async () => {
    const rec = { v: 1, by: 'sonnet', light: 'L', heavy: 'H', line: 'N', t: 5 }
    const fake = {
      fs: {
        list: async (p: string) => (p === `${DATA}/summaries/ab` ? [{ name: 'abcdef.json', kind: 'file' }] : []),
        read: async (p: string) => (p === `${DATA}/summaries/ab/abcdef.json` ? JSON.stringify(rec) : ''),
      },
    }
    expect(await cacheGet(fake as never, newCache(DATA), 'abcdef', 10)).toEqual(rec)
    expect(await cacheGet(fake as never, newCache(DATA), 'abzzzz', 10)).toBe(undefined)
  })

  test('script mode makes no model call', { options: { ...OPTS, summarizer: 'script' } }, async ($, on) => {
    const tb = longSession(30)
    const w = world(on, { files: { [TPATH]: tb.jsonl() } })
    on('session.compact', (_, e) => coreLike(2)(e))
    const r = await compactSeen($, { trigger: 'auto', messages: tb.messages })
    expect(w.prompts.length).toBe(0)
    const text = r.messages?.[0]?.text ?? ''
    expect(text.startsWith(MARKER)).toBe(true)
    expect(text).toContain('[tools used: Bash')
  })

  test('earlier compactions show as older stretches', { options: OPTS }, async ($, on) => {
    const tb = longSession(12)
    const kept = tb.messages.slice(-2).map(m => m.handle as string)
    tb.boundary(`${MARKER}\nan earlier rebuilt history`)
    tb.copyKept(kept)
    for (let i = 13; i <= 30; i++) tb.turn(i, `Request ${i}: second stretch item ${i}. ` + 'more '.repeat(360), `Done ${i}.`)
    const w = world(on, { files: { [TPATH]: tb.jsonl() } })
    on('session.compact', (_, e) => coreLike(2)(e))
    const r = await compactSeen($, { trigger: 'auto', messages: tb.messages })
    const text = r.messages?.[0]?.text ?? ''
    expect(text).toContain('##### Stretch 1 of the session (compacted 1 time(s) before the newest stretch) #####')
    expect(text).toContain('##### Stretch 2 of the session (the newest stretch) #####')
    expect(text).not.toContain('an earlier rebuilt history')
    expect(logRows(w.files).find(x => x.event === 'compact')?.stretches).toBe(2)
  })
})

describe('falling back to the built-in result', () => {
  const expectCore = (r: { messages?: readonly SessionMessage[] }): void => {
    expect(r.messages?.[0]?.handle).toBe('core-summary')
    expect(r.messages?.[0]?.text).toContain('CORE SUMMARY')
  }

  for (const step of ['prepare', 'layout', 'overrun'] as const) {
    test(`forced failure at ${step}`, { options: { ...OPTS, debugForceFallback: step } }, async ($, on) => {
      const tb = longSession(30)
      const w = world(on, { files: { [TPATH]: tb.jsonl() } })
      on('session.compact', (_, e) => coreLike(2)(e))
      const r = await compactSeen($, { trigger: 'auto', messages: tb.messages })
      expectCore(r)
      expect(r.messages?.length).toBe(3)
      expect(logRows(w.files).find(x => x.event === 'fallback')?.reason).toBe(step === 'overrun' ? 'overrun' : `forced-${step}`)
    })
  }

  test('a throw after core ran: the .catch replays core', { options: { ...OPTS, debugForceFallback: 'throw-after-core' } }, async ($, on) => {
    const tb = longSession(5)
    const w = world(on, { files: { [TPATH]: tb.jsonl() } })
    let calls = 0
    on('session.compact', (_, e) => {
      calls++
      return coreLike(2)(e)
    })
    const r = await compactSeen($, { trigger: 'auto', messages: tb.messages })
    expectCore(r)
    expect(calls).toBe(1)
    await w.clock?.advance(10)
    expect(logRows(w.files).find(x => x.event === 'fallback')?.reason).toBe('hook-error')
  })

  test('the hook outrunning its budget: core result', { options: { ...OPTS, debugForceFallback: 'timeout' }, timeoutMs: 90000 }, async ($, on) => {
    const tb = longSession(5)
    world(on, { files: { [TPATH]: tb.jsonl() } })
    on('session.compact', (_, e) => coreLike(2)(e))
    const r = await compactSeen($, { trigger: 'auto', messages: tb.messages })
    expectCore(r)
  })

  test('core returned more than one new message', { options: OPTS }, async ($, on) => {
    const tb = longSession(10)
    const w = world(on, { files: { [TPATH]: tb.jsonl() } })
    on('session.compact', (_, e) => {
      const c = coreLike(2)(e)
      return { ...c, messages: [...c.messages, { role: 'user' as const, text: 'extra', toolUses: [], handle: 'core-extra' }] }
    })
    const r = await compactSeen($, { trigger: 'auto', messages: tb.messages })
    expectCore(r)
    expect(logRows(w.files).find(x => x.event === 'fallback')?.reason).toBe('unexpected-core-shape')
  })

  test('core kept no messages', { options: OPTS }, async ($, on) => {
    const tb = longSession(10)
    const w = world(on, { files: { [TPATH]: tb.jsonl() } })
    on('session.compact', (_, e) => coreLike(0)(e))
    const r = await compactSeen($, { trigger: 'auto', messages: tb.messages })
    expect(r.messages?.length).toBe(1)
    expect(logRows(w.files).find(x => x.event === 'fallback')?.reason).toBe('no-kept-messages')
  })

  test('kept messages not found in the transcript', { options: OPTS }, async ($, on) => {
    const tb = longSession(10)
    const ghost: SessionMessage = { role: 'user', text: 'a message the transcript does not have', toolUses: [], handle: 'ghost' }
    const w = world(on, { files: { [TPATH]: tb.jsonl() } })
    on('session.compact', (_, e) => coreLike(1)(e))
    const r = await compactSeen($, { trigger: 'auto', messages: [...tb.messages, ghost] })
    expectCore(r)
    expect(logRows(w.files).find(x => x.event === 'fallback')?.reason).toBe('cut-not-found')
  })

  test('kept messages too big for the budget', { options: OPTS }, async ($, on) => {
    const tb = longSession(10)
    tb.user('huge paste ' + 'p'.repeat(40000))
    const w = world(on, { files: { [TPATH]: tb.jsonl() } })
    on('session.compact', (_, e) => coreLike(1)(e))
    const r = await compactSeen($, { trigger: 'auto', messages: tb.messages })
    expectCore(r)
    expect(logRows(w.files).find(x => x.event === 'fallback')?.reason).toBe('tail-too-big')
  })

  test('older stretches get a floor line from the model, cached for the next compaction', { options: OPTS }, async ($, on) => {
    const tb = new TranscriptBuilder()
    for (let i = 1; i <= 12; i++) tb.turn(i, `Request ${i}: please handle item ${i}. ` + `Detail ${i} `.repeat(150), `Done with request ${i}. ` + `Note ${i} `.repeat(600))
    tb.boundary('an earlier summary')
    for (let i = 13; i <= 24; i++) tb.turn(i, `Request ${i}: please handle item ${i}. ` + `Detail ${i} `.repeat(150), `Done with request ${i}. ` + `Note ${i} `.repeat(600))
    const isFloor = (sys: string): boolean => sys.startsWith('You write the one line')
    const w = world(on, { files: { [TPATH]: tb.jsonl() }, model: (sys, p) => (isFloor(sys) ? 'In short: Items 1 to 12 handled, value-84 at the end.' : defaultModel(sys, p)) })
    on('session.compact', (_, e) => coreLike(2)(e))
    const r1 = await compactSeen($, { trigger: 'auto', messages: tb.messages })
    const text = r1.messages?.[0]?.text ?? ''
    expect(text).toContain('before the newest stretch) #####\nIn short: Items 1 to 12 handled, value-84 at the end.')
    const floorCalls = w.prompts.filter(x => isFloor(x.system))
    expect(floorCalls.length).toBe(1)
    expect(floorCalls[0]?.prompt).toContain('REQUEST: Request 1: please handle item 1.')
    expect(floorCalls[0]?.prompt).not.toContain('Request 13:')
    const log = logRows(w.files).find(x => x.event === 'compact')
    expect(log?.floor).toEqual(expect.objectContaining({ stretches: 1, written: 1 }))
    await compactSeen($, { trigger: 'auto', messages: tb.messages })
    expect(w.prompts.filter(x => isFloor(x.system)).length).toBe(1)
  })

  test('blocks cached under the p1 prompts keep their light and heavy texts and only get a new line', { options: OPTS }, async ($, on) => {
    const tb = longSession(30)
    // The cache as 0.1.3 left it: every block summarised under p1.
    const tx = new Transcript()
    tx.feed(tb.jsonl(), true)
    const s = newSess(DEFAULTS)
    const files: Record<string, string> = { [TPATH]: tb.jsonl() }
    makeBlocks(buildStretches(tx.chain()).stretches, true).forEach((b, i) => {
      const k = keyOf(s, b, 'p1')
      files[`${DATA}/summaries/${k.slice(0, 2)}/${k}.json`] = JSON.stringify({ v: 1, by: 'sonnet', light: `OLD LIGHT ${i}`, heavy: `OLD HEAVY ${i}`, line: `OLD LINE ${i}`, t: Date.now() })
    })
    const w = world(on, { files })
    on('session.compact', (_, e) => coreLike(2)(e))
    const r = await compactSeen($, { trigger: 'auto', messages: tb.messages })
    const text = r.messages?.[0]?.text ?? ''
    expect(w.prompts.some(x => x.system === LIGHT_SYS || x.system === HEAVY_SYS)).toBe(false)
    expect(w.prompts.some(x => x.system === LINE_SYS)).toBe(true)
    expect(text).toContain('OLD LIGHT')
    expect(text).not.toContain('OLD LINE')
  })

  test('light done, heavy and line failing: the light text is kept and reused, the rest comes from the script', { options: OPTS }, async ($, on) => {
    const tb = longSession(30)
    const w = world(on, { files: { [TPATH]: tb.jsonl() }, model: (sys, p) => (sys.startsWith('You clean up') ? defaultModel(sys, p) : undefined) })
    on('session.compact', (_, e) => coreLike(2)(e))
    const r = await compactSeen($, { trigger: 'auto', messages: tb.messages })
    const text = r.messages?.[0]?.text ?? ''
    expect(text.startsWith(MARKER)).toBe(true)
    // Every later round asked only for heavy and line: no block went to the light step twice.
    const light = w.prompts.filter(x => x.system.startsWith('You clean up'))
    expect(light.length > 0).toBe(true)
    for (let i = 1; i <= 30; i++) expect(light.filter(x => x.prompt.includes(`Request ${i}: please`)).length <= 1).toBe(true)
    // Short and one-line summaries come from the script (the reply's first sentence), not from the cut raw log.
    // Each entry starts with the request verbatim; the summary is the line after.
    const short = [...text.matchAll(/--- Block \d+ \((?:short summary|one-line summary)\) ---\n([\s\S]*?)(?:\n\n|$)/g)]
      .map(m => (m[1] as string).split('\n').filter(l => !l.startsWith('USER (verbatim)')).join(' '))
    expect(short.length > 0).toBe(true)
    expect(short.every(x => x.startsWith('Done with request'))).toBe(true)
  })

  test('model errors: stand-ins, still a rebuilt history', { options: OPTS }, async ($, on) => {
    const tb = longSession(30)
    const w = world(on, { files: { [TPATH]: tb.jsonl() }, model: () => undefined })
    on('session.compact', (_, e) => coreLike(2)(e))
    const r = await compactSeen($, { trigger: 'auto', messages: tb.messages })
    expect(r.messages?.[0]?.text.startsWith(MARKER)).toBe(true)
    const log = logRows(w.files).find(x => x.event === 'compact')
    expect((log?.standInsUsed as number) > 0).toBe(true)
  })

  test('precompute, a subagent and a skipped compaction pass through untouched', { options: { skipBuiltinSummary: false } }, async ($, on) => {
    const tb = longSession(10)
    const w = world(on, { files: { [TPATH]: tb.jsonl() } })
    on('session.compact', (_, e) => (e.trigger === 'manual' ? { skip: 'vetoed' } : coreLike(2)(e)))
    expectCore(await compactSeen($, { trigger: 'precompute', messages: tb.messages }))
    expectCore(await compactSeen($, { trigger: 'auto', agentId: 'agent-1', messages: tb.messages }))
    expect((await compactSeen($, { trigger: 'manual', messages: tb.messages })).skip).toBe('vetoed')
    expect(w.prompts.length).toBe(0)
  })

  test('turned off: core result', { options: { enabled: false } }, async ($, on) => {
    const tb = longSession(10)
    world(on, { files: { [TPATH]: tb.jsonl() } })
    on('session.compact', (_, e) => coreLike(2)(e))
    expectCore(await compactSeen($, { trigger: 'auto', messages: tb.messages }))
  })

  test('non-ASCII text survives the byte reads', { options: OPTS }, async ($, on) => {
    const tb = new TranscriptBuilder()
    for (let i = 1; i <= 6; i++) tb.turn(i, `Request ${i} with a non-ASCII word: smörgåsbord ${'ö'.repeat(3000)}`, `Done ${i}.`)
    world(on, { files: { [TPATH]: tb.jsonl() } })
    on('session.compact', (_, e) => coreLike(2)(e))
    const r = await compactSeen($, { trigger: 'auto', messages: tb.messages })
    expect(r.messages?.[0]?.text).toContain('Request 1 with a non-ASCII word: smörgåsbord')
  })
})

describe('skipping the built-in summary', () => {
  const SKIP = { ...OPTS, skipBuiltinSummary: true }
  type Call = { n: number; instructions: string | undefined }
  const recordCore = (on: Parameters<typeof world>[0], calls: Call[]) =>
    on('session.compact', (_, e) => {
      calls.push({ n: e.messages.length, instructions: e.instructions })
      return coreLike(1)(e)
    })

  test('core runs over the tail only; the result is the history, the tail and what core kept', { options: SKIP }, async ($, on) => {
    const tb = longSession(30)
    const w = world(on, { files: { [TPATH]: tb.jsonl() } })
    const calls: Call[] = []
    recordCore(on, calls)
    const r = await compactSeen($, { trigger: 'auto', messages: tb.messages })
    if (r.skip !== undefined) throw new Error(r.skip)
    expect(calls.length).toBe(1)
    const tailN = calls[0]?.n ?? 0
    expect(tailN > 0 && tailN < tb.messages.length).toBe(true)
    expect(calls[0]?.instructions).toContain('thrown away')
    const first = r.messages[0] as SessionMessage
    expect(first.text.startsWith(MARKER + '\n')).toBe(true)
    expect(r.messages.some(m => m.text.includes('CORE SUMMARY'))).toBe(false)
    // The whole tail, word for word and in order, with its handles.
    expect(r.messages.slice(1).map(m => m.handle)).toEqual(tb.messages.slice(-tailN).map(m => m.handle))
    expect(r.messages[1]?.role).toBe('assistant')
    expect(logRows(w.files).find(x => x.event === 'compact')?.mode).toBe('skip')
  })

  test('a failure before the tail step: the full built-in compaction runs', { options: { ...SKIP, debugForceFallback: 'layout' } }, async ($, on) => {
    const tb = longSession(30)
    const w = world(on, { files: { [TPATH]: tb.jsonl() } })
    const calls: Call[] = []
    recordCore(on, calls)
    const r = await compactSeen($, { trigger: 'auto', messages: tb.messages })
    expect(calls.map(c => c.n)).toEqual([tb.messages.length])
    expect(r.messages?.[0]?.text).toContain('CORE SUMMARY')
    expect(logRows(w.files).find(x => x.event === 'fallback')?.stage).toBe('before-tail')
  })

  test('a failure after the tail step: the full built-in compaction runs after all', { options: { ...SKIP, debugForceFallback: 'throw-after-core' } }, async ($, on) => {
    const tb = longSession(30)
    const w = world(on, { files: { [TPATH]: tb.jsonl() } })
    const calls: Call[] = []
    recordCore(on, calls)
    const r = await compactSeen($, { trigger: 'auto', messages: tb.messages })
    expect(calls.length).toBe(2)
    expect(calls[1]?.n).toBe(tb.messages.length)
    expect(calls[1]?.instructions).toBe(undefined)
    expect(r.messages?.[0]?.text).toContain('CORE SUMMARY')
    expect(logRows(w.files).find(x => x.event === 'fallback')?.stage).toBe('after-tail')
  })

  test('the hook outrunning its budget after the tail step: the .catch puts the history in front', { options: { ...SKIP, debugForceFallback: 'timeout' }, timeoutMs: 90000 }, async ($, on) => {
    const tb = longSession(30)
    world(on, { files: { [TPATH]: tb.jsonl() } })
    const calls: Call[] = []
    recordCore(on, calls)
    const r = await compactSeen($, { trigger: 'auto', messages: tb.messages })
    expect(calls.length).toBe(1)
    expect(r.messages?.[0]?.text.startsWith(MARKER)).toBe(true)
    expect(r.messages?.some(m => m.text.includes('CORE SUMMARY'))).toBe(false)
  })

  test('precompute is skipped (there is nothing of core to keep)', { options: SKIP }, async ($, on) => {
    const tb = longSession(5)
    world(on, { files: { [TPATH]: tb.jsonl() } })
    const calls: Call[] = []
    recordCore(on, calls)
    const r = await compactSeen($, { trigger: 'precompute', messages: tb.messages })
    expect(typeof r.skip).toBe('string')
    expect(calls.length).toBe(0)
  })
})
