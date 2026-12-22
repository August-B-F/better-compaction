import { describe, expect, test } from 'claude-code/testing'
import type { SessionMessage } from 'claude-code'
import { buildStretches, MARKER, Transcript } from '../hooks/lib/transcript'
import { makeBlocks } from '../hooks/lib/blocks'
import { DEFAULTS, readConfig } from '../hooks/lib/config'
import { keyOf, newSess } from '../hooks/lib/engine'
import { HEAVY_SYS, LIGHT_SYS, LINE_SYS } from '../hooks/lib/summaries'
import { cacheGet, newCache } from '../hooks/lib/cache'
import { fmtRange } from '../hooks/lib/text'
import { compactSeen, coreLike, DATA, defaultModel, longSession, TPATH, TranscriptBuilder, world, type World } from './fixtures'

const OPTS = { budgetTokens: 15000, skipBuiltinSummary: false }
/** The old way: the compaction waits for the model to write whatever is missing. */
const WAIT = { ...OPTS, compactWaitSeconds: 120, quickCompactMax: 0 }
/** Never waits for the model. */
const NOWAIT = { compactWaitSeconds: 0 }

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

  test('core summary is replaced by the rebuilt history; kept messages stay with their handles', { options: WAIT }, async ($, on) => {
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
    expect(first.text).toContain(`transcript at: ${TPATH}`)
    expect(first.text).not.toContain('CORE SUMMARY')
    // Request 1 is old: one-line or short, with the user's words kept.
    expect(first.text).toContain('USER (verbatim): Request 1: please handle item 1.')
    expect(r.messages.slice(1).map(m => m.handle)).toEqual(tb.messages.slice(-2).map(m => m.handle))
    expect(r.messages.length).toBe(3)
    // The newest request before the kept messages is in the cleaned log, word for word.
    expect(first.text).toContain('Request 30: please handle item 30.')
    expect(Math.floor(first.text.length / 2.4) < 15000).toBe(true)
    expect(w.prompts.length > 0).toBe(true)
    expect(w.prompts.every(p => p.model === 'claude-sonnet-5-6')).toBe(true)
    const log = logRows(w.files).find(x => x.event === 'compact')
    expect(log?.cutBy).toBe('handle')
    expect([...w.files.keys()].some(k => k.startsWith(`${DATA}/summaries/`))).toBe(true)
  })

  test('summaries are reused at the next compaction', { options: WAIT }, async ($, on) => {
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
    // Each stretch header carries the stretch's local time range (rows are a minute apart, from 09:00 UTC;
    // the last two rows of stretch 1 were kept, so they count in stretch 2).
    const t0 = Date.parse('2026-01-01T09:01:00Z')
    expect(text).toContain(`##### Stretch 1 of the session (${fmtRange(t0, t0 + 45 * 60_000)}, compacted 1 time(s) before the newest stretch) #####`)
    expect(text).toMatch(/##### Stretch 2 of the session \(\d{4}-\d\d-\d\d \d\d:\d\d to [\d :-]+, the newest stretch\) #####/)
    expect(text).toMatch(/--- Block \d+, \d{4}-\d\d-\d\d \d\d:\d\d \(/)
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

  test('older stretches get a floor line from the model, cached for the next compaction', { options: WAIT }, async ($, on) => {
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

  test('blocks cached under the p1 prompts keep their light and heavy texts and only get a new line', { options: WAIT }, async ($, on) => {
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

  test('light done, heavy and line failing: the light text is kept and reused, the rest comes from the script', { options: WAIT }, async ($, on) => {
    const tb = longSession(30)
    const w = world(on, { files: { [TPATH]: tb.jsonl() }, model: (sys, p) => (sys.startsWith('You clean up') ? defaultModel(sys, p).replace(/(LIGHT summary of block \d+\.)/g, '$1' + ' word'.repeat(30)) : undefined) })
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
    const short = [...text.matchAll(/--- Block \d+, [\d :-]+ \((?:short summary|one-line summary)\) ---\n([\s\S]*?)(?:\n\n|$)/g)]
      .map(m => (m[1] as string).split('\n').filter(l => !l.startsWith('USER (verbatim)')).join(' '))
    expect(short.length > 0).toBe(true)
    expect(short.every(x => x.startsWith('Done with request'))).toBe(true)
  })

  test('model errors: stand-ins, still a rebuilt history', { options: WAIT }, async ($, on) => {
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

/** Fires the background timers (the catch-up after a compaction) and lets the work they start finish. */
// The test runtime has timers but its types don't name them.
const nextTick = (globalThis as unknown as { setTimeout: (f: () => void, ms: number) => unknown }).setTimeout

async function settle(w: World, ms = 3000): Promise<void> {
  await w.clock?.advance(ms)
  for (let i = 0; i < 400; i++) await new Promise<void>(r => nextTick(r, 0))
}

type Row = Record<string, unknown> & { summarizedNow?: { calls: number }; catchUp?: { blocks: number; floors: number }; standInsUsed?: number }

describe('compactWaitSeconds 0: never waiting for the model', () => {
  const isFloor = (sys: string): boolean => sys.startsWith('You write the one line')

  for (const skip of [true, false]) {
    test(`${skip ? 'skip' : 'full built-in'} mode: no model call during the compaction, script text shows, the model writes it right after and the next compaction uses it`, { options: { budgetTokens: 15000, skipBuiltinSummary: skip, ...NOWAIT } }, async ($, on) => {
      const tb = longSession(30)
      const w = world(on, { files: { [TPATH]: tb.jsonl() } })
      on('session.compact', (_, e) => coreLike(skip ? 1 : 2)(e))
      const r1 = await compactSeen($, { trigger: 'auto', messages: tb.messages })
      expect(w.prompts.length).toBe(0)
      const t1 = r1.messages?.[0]?.text ?? ''
      expect(t1.startsWith(MARKER)).toBe(true)
      expect(t1).not.toContain('summary of block')
      // Script one-liners: the reply's first sentence under the request.
      expect(t1).toMatch(/\(one-line summary\) ---\n(?:USER \(verbatim\): [^\n]*\n)+Done with request \d+\./)
      const c1 = logRows(w.files).filter(x => x.event === 'compact')[0] as Row
      expect(c1.summarizedNow?.calls).toBe(0)
      expect((c1.standInsUsed ?? 0) > 0).toBe(true)
      expect(c1.catchUp?.blocks).toBe(c1.standInsUsed)
      // Right after: the model writes the blocks that showed as script text (none is marked failed).
      await settle(w)
      const cu = logRows(w.files).find(x => x.event === 'catch-up') as Row | undefined
      expect((cu?.blocks as number) >= (c1.standInsUsed as number)).toBe(true)
      expect(cu?.standIns).toBe(0)
      const n = w.prompts.length
      expect(n > 0).toBe(true)
      const r2 = await compactSeen($, { trigger: 'auto', messages: tb.messages })
      const t2 = r2.messages?.[0]?.text ?? ''
      expect(t2).toContain('summary of block')
      const c2 = logRows(w.files).filter(x => x.event === 'compact')[1] as Row
      expect(c2.summarizedNow?.calls).toBe(0)
      expect(w.prompts.length).toBe(n)
      expect((c2.standInsUsed as number) < (c1.standInsUsed as number)).toBe(true)
    })
  }

  test('full built-in mode: what the model finishes while Claude Code writes its own summary is used', { options: { budgetTokens: 15000, skipBuiltinSummary: false, ...NOWAIT } }, async ($, on) => {
    const tb = longSession(30)
    const w = world(on, { files: { [TPATH]: tb.jsonl() } })
    // Claude Code's own summary takes a while: the background work runs meanwhile.
    on('session.compact', async (_, e) => {
      await settle(w)
      return coreLike(2)(e)
    })
    const r = await compactSeen($, { trigger: 'auto', messages: tb.messages })
    expect(w.prompts.length > 0).toBe(true)
    expect(r.messages?.[0]?.text).toContain('summary of block')
    const c = logRows(w.files).find(x => x.event === 'compact') as Row
    expect(c.summarizedNow?.calls).toBe(0)
  })

  test("older stretches show a script floor line during the compaction; the model's lines are written right after", { options: { budgetTokens: 15000, ...NOWAIT } }, async ($, on) => {
    const tb = new TranscriptBuilder()
    for (let i = 1; i <= 12; i++) tb.turn(i, `Request ${i}: please handle item ${i}. ` + `Detail ${i} `.repeat(150), `Done with request ${i}. ` + `Note ${i} `.repeat(600))
    tb.boundary('an earlier summary')
    for (let i = 13; i <= 24; i++) tb.turn(i, `Request ${i}: please handle item ${i}. ` + `Detail ${i} `.repeat(150), `Done with request ${i}. ` + `Note ${i} `.repeat(600))
    const w = world(on, { files: { [TPATH]: tb.jsonl() }, model: (sys, p) => (isFloor(sys) ? 'In short: Items 1 to 12 handled, value-84 at the end.' : defaultModel(sys, p)) })
    on('session.compact', (_, e) => coreLike(1)(e))
    const r1 = await compactSeen($, { trigger: 'auto', messages: tb.messages })
    expect(r1.messages?.[0]?.text).toContain('before the newest stretch) #####\nIn short: Requests: Request 1: please handle item 1.')
    expect(w.prompts.length).toBe(0)
    const c1 = logRows(w.files).find(x => x.event === 'compact') as Row
    expect(c1.floor).toEqual(expect.objectContaining({ stretches: 1, cached: 0, written: 0, script: 1 }))
    // Stretch 1's line, and the line of stretch 2, which closes with this compaction.
    expect(c1.catchUp?.floors).toBe(2)
    await settle(w)
    const floorCalls = w.prompts.filter(x => isFloor(x.system))
    expect(floorCalls.length).toBe(2)
    expect(floorCalls.some(x => x.prompt.includes('REQUEST: Request 13:'))).toBe(true)
    const r2 = await compactSeen($, { trigger: 'auto', messages: tb.messages })
    expect(r2.messages?.[0]?.text).toContain('before the newest stretch) #####\nIn short: Items 1 to 12 handled, value-84 at the end.')
  })

  test('compactWaitSeconds: 120 by default, 0 never waits; quickCompactMax: 1 by default', () => {
    expect(DEFAULTS.compactWaitSeconds).toBe(120)
    expect(readConfig({}).compactWaitSeconds).toBe(120)
    expect(readConfig({ compactWaitSeconds: 0 }).compactWaitSeconds).toBe(0)
    expect(readConfig({ compactWaitSeconds: '5' }).compactWaitSeconds).toBe(5)
    expect(readConfig({ compactWaitSeconds: -3 }).compactWaitSeconds).toBe(0)
    expect(DEFAULTS.quickCompactMax).toBe(1)
    expect(readConfig({}).quickCompactMax).toBe(1)
    expect(readConfig({ quickCompactMax: '3' }).quickCompactMax).toBe(3)
    expect(readConfig({ quickCompactMax: -1 }).quickCompactMax).toBe(0)
  })

  test('a block the deadline cut short is not marked failed: it is written in full afterwards', { options: { budgetTokens: 15000, compactWaitSeconds: 0.1, quickCompactMax: 0 } }, async ($, on) => {
    const tb = longSession(30)
    // During the compactions every call runs past the 100 ms wait and comes back empty (a timeout).
    let isSlow = true
    const w = world(on, {
      files: { [TPATH]: tb.jsonl() },
      model: (sys, p) => {
        if (!isSlow) return defaultModel(sys, p)
        const end = Date.now() + 150
        while (Date.now() < end) {
          // busy wait
        }
        return undefined
      },
    })
    on('session.compact', (_, e) => coreLike(1)(e))
    // Three cut-short compactions in a row used to mark these blocks failed for good.
    for (let k = 0; k < 3; k++) await compactSeen($, { trigger: 'auto', messages: tb.messages })
    const cs = logRows(w.files).filter(x => x.event === 'compact') as Row[]
    expect(cs.map(c => (c.summarizedNow?.calls ?? 0) > 0 && (c.standInsUsed ?? 0) > 0)).toEqual([true, true, true])
    isSlow = false
    await settle(w)
    const cu = logRows(w.files).find(x => x.event === 'catch-up') as Row | undefined
    // Every block shown with a stand-in is written; none was given up on.
    expect((cu?.queuedBlocks as number) > 0).toBe(true)
    expect(cu?.blocks).toBe(cu?.queuedBlocks)
    expect(cu?.standIns).toBe(0)
  })
})

type Quick = Row & { waited?: boolean; missingAtStart?: { blocks: number; floors: number; pushedOut: number }; floor?: { script: number; written: number } }

describe('defaults: no wait when at most one summary is missing, a wait when more is', () => {
  const isFloor = (sys: string): boolean => sys.startsWith('You write the one line')

  test('nothing prepared: the compaction waits for the model, as before 0.1.8', { options: { budgetTokens: 15000 } }, async ($, on) => {
    const tb = longSession(30)
    const w = world(on, { files: { [TPATH]: tb.jsonl() } })
    on('session.compact', (_, e) => coreLike(1)(e))
    const r = await compactSeen($, { trigger: 'auto', messages: tb.messages })
    const c = logRows(w.files).find(x => x.event === 'compact') as Quick
    expect((c.missingAtStart?.blocks ?? 0) > 1).toBe(true)
    expect(c.waited).toBe(true)
    expect((c.summarizedNow?.calls ?? 0) > 0).toBe(true)
    expect(c.standInsUsed).toBe(0)
    expect(r.messages?.[0]?.text).toContain('summary of block')
  })

  test('one block missing: no model call during the compaction, script text for it, the model writes it right after', { options: { budgetTokens: 15000 } }, async ($, on) => {
    const tb = longSession(32)
    // Background prep wrote every summary but one: that call failed once.
    let failOne = true
    const w = world(on, {
      files: { [TPATH]: tb.jsonl() },
      model: (sys, p) => (failOne && !isFloor(sys) && p.includes('Request 6:') ? undefined : defaultModel(sys, p)),
    })
    on('session.compact', (_, e) => coreLike(1)(e))
    on('classic.PostToolUse', () => ({}))
    await $.classic.PostToolUse({ tool_name: 'Read', tool_input: {}, tool_response: { stdout: 'ok' }, tool_use_id: 'p1' })
    await settle(w)
    const prep = logRows(w.files).find(x => x.event === 'prepare')
    expect(prep?.standIns).toBe(1)
    failOne = false
    const n = w.prompts.length
    const r1 = await compactSeen($, { trigger: 'auto', messages: tb.messages })
    const c1 = logRows(w.files).filter(x => x.event === 'compact')[0] as Quick
    expect(c1.missingAtStart).toEqual({ blocks: 1, floors: 0, pushedOut: 0 })
    expect(c1.waited).toBe(false)
    expect(c1.summarizedNow?.calls).toBe(0)
    expect(w.prompts.length).toBe(n)
    expect(c1.standInsUsed).toBe(1)
    expect(c1.catchUp?.blocks).toBe(1)
    expect(r1.messages?.[0]?.text).toContain('summary of block')
    await settle(w)
    const cu = logRows(w.files).find(x => x.event === 'catch-up') as Row | undefined
    expect(cu?.blocks).toBe(1)
    expect(cu?.standIns).toBe(0)
    expect(w.prompts.length > n).toBe(true)
    await compactSeen($, { trigger: 'auto', messages: tb.messages })
    const c2 = logRows(w.files).filter(x => x.event === 'compact')[1] as Quick
    expect(c2.standInsUsed).toBe(0)
    expect(c2.missingAtStart).toEqual({ blocks: 0, floors: 0, pushedOut: 0 })
  })

  test('one block missing but its script text would push old blocks out: a wait', { options: { budgetTokens: 15000 } }, async ($, on) => {
    const tb = new TranscriptBuilder()
    for (let i = 1; i <= 20; i++) tb.turn(i, `Request ${i}: please handle item ${i}. ` + `Detail ${i} `.repeat(20), `Done with request ${i}. ` + `Note ${i} `.repeat(i % 3 === 0 ? 900 : 120))
    const w = world(on, { files: { [TPATH]: tb.jsonl() } })
    on('session.compact', (_, e) => coreLike(1)(e))
    await compactSeen($, { trigger: 'auto', messages: tb.messages.slice(0, -8) })
    const n = w.prompts.length
    await compactSeen($, { trigger: 'auto', messages: tb.messages })
    const c2 = logRows(w.files).filter(x => x.event === 'compact')[1] as Quick & { dropped?: number }
    expect(c2.missingAtStart?.blocks).toBe(1)
    expect((c2.missingAtStart?.pushedOut ?? 0) > 0).toBe(true)
    expect(c2.waited).toBe(true)
    expect(w.prompts.length > n).toBe(true)
    expect(c2.dropped).toBe(0)
    expect(c2.standInsUsed).toBe(0)
  })

  test('one stretch line missing: no wait, its script line shows; two missing: a wait', { options: { budgetTokens: 15000 } }, async ($, on) => {
    const tb = new TranscriptBuilder()
    const stretch = (from: number, to: number): void => {
      for (let i = from; i <= to; i++) tb.turn(i, `Request ${i}: please handle item ${i}. ` + `Detail ${i} `.repeat(150), `Done with request ${i}. ` + `Note ${i} `.repeat(600))
    }
    stretch(1, 8)
    tb.boundary('an earlier summary')
    stretch(9, 16)
    tb.boundary('a later summary')
    stretch(17, 24)
    let floorsFail = true
    const w = world(on, {
      files: { [TPATH]: tb.jsonl() },
      model: (sys, p) => (isFloor(sys) ? (floorsFail ? undefined : 'In short: Items handled, value-84 at the end.') : defaultModel(sys, p)),
    })
    on('session.compact', (_, e) => coreLike(1)(e))
    // First: blocks are written (a wait), both floor lines fail.
    await compactSeen($, { trigger: 'auto', messages: tb.messages })
    const c1 = logRows(w.files).filter(x => x.event === 'compact')[0] as Quick
    expect(c1.waited).toBe(true)
    expect(c1.floor?.script).toBe(2)
    // Two lines missing: the next compaction waits and the model writes them.
    floorsFail = false
    const r2 = await compactSeen($, { trigger: 'auto', messages: tb.messages })
    const c2 = logRows(w.files).filter(x => x.event === 'compact')[1] as Quick
    expect(c2.missingAtStart).toEqual({ blocks: 0, floors: 2, pushedOut: 0 })
    expect(c2.waited).toBe(true)
    expect(c2.floor?.written).toBe(2)
    expect(r2.messages?.[0]?.text).toContain('In short: Items handled, value-84 at the end.')
  })

  test('one stretch line missing and every block ready: no wait', { options: { budgetTokens: 15000 } }, async ($, on) => {
    const tb = new TranscriptBuilder()
    for (let i = 1; i <= 12; i++) tb.turn(i, `Request ${i}: please handle item ${i}. ` + `Detail ${i} `.repeat(150), `Done with request ${i}. ` + `Note ${i} `.repeat(600))
    tb.boundary('an earlier summary')
    for (let i = 13; i <= 24; i++) tb.turn(i, `Request ${i}: please handle item ${i}. ` + `Detail ${i} `.repeat(150), `Done with request ${i}. ` + `Note ${i} `.repeat(600))
    let floorsFail = true
    const w = world(on, {
      files: { [TPATH]: tb.jsonl() },
      model: (sys, p) => (isFloor(sys) ? (floorsFail ? undefined : 'In short: Items 1 to 12 handled.') : defaultModel(sys, p)),
    })
    on('session.compact', (_, e) => coreLike(1)(e))
    await compactSeen($, { trigger: 'auto', messages: tb.messages })
    floorsFail = false
    const n = w.prompts.length
    const r2 = await compactSeen($, { trigger: 'auto', messages: tb.messages })
    const c2 = logRows(w.files).filter(x => x.event === 'compact')[1] as Quick
    expect(c2.missingAtStart).toEqual({ blocks: 0, floors: 1, pushedOut: 0 })
    expect(c2.waited).toBe(false)
    expect(w.prompts.length).toBe(n)
    expect(r2.messages?.[0]?.text).toContain('#####\nIn short: Requests: Request 1: please handle item 1.')
    // Written right after, shown at the next compaction.
    await settle(w)
    const r3 = await compactSeen($, { trigger: 'auto', messages: tb.messages })
    expect(r3.messages?.[0]?.text).toContain('In short: Items 1 to 12 handled.')
  })
})
