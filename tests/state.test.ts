import { describe, expect, test } from 'claude-code/testing'
import type { EngineInterface } from 'claude-code'
import { cronNext, liveState, parseGitStatus, questionsIn, renderState, repoRoots, type State } from '../hooks/lib/state'
import { buildStretches, Transcript, type Ev } from '../hooks/lib/transcript'
import { fmtTime, PASTE_MAX, userShown } from '../hooks/lib/text'
import { checkStale, naturalCompact, newSess, setUp } from '../hooks/lib/engine'
import { DEFAULTS } from '../hooks/lib/config'
import { compactSeen, coreLike, DATA, longSession, TPATH, TranscriptBuilder, world } from './fixtures'

const HOUR = 3600_000

/** The conversation's events and the transcript's end notices, as the engine reads them. */
function parse(tb: TranscriptBuilder, extra: string[] = []): { events: Ev[]; t: Transcript } {
  const t = new Transcript()
  t.feed(tb.jsonl() + extra.join('\n') + (extra.length ? '\n' : ''), true)
  const { stretches } = buildStretches(t.chain())
  return { events: stretches.flat(), t }
}

const bgBash = (tb: TranscriptBuilder, id: string, cmd: string): void => {
  tb.assistant('', [{ id: `use-${id}`, name: 'Bash', input: { command: cmd, description: `run ${id}`, run_in_background: true } }])
  tb.result(`use-${id}`, `Command running in background with ID: ${id}. Output is being written to: /tmp/tasks/${id}.output`)
}
const notice = (id: string, status: string): string =>
  `<task-notification>\n<task-id>${id}</task-id>\n<status>${status}</status>\n<summary>Background command "x" ${status}</summary>\n</task-notification>`

describe('where things stand', () => {
  test('a background job is listed until a completion notice or a stop; a notice that only reports progress keeps it', () => {
    const tb = new TranscriptBuilder()
    tb.user('start the three jobs please')
    bgBash(tb, 'job1', 'python train.py --epochs 10')
    bgBash(tb, 'job2', 'npm run build')
    bgBash(tb, 'job3', 'sleep 600')
    tb.assistant('', [{ id: 'stop1', name: 'TaskStop', input: { task_id: 'job3' } }])
    tb.result('stop1', '{"message":"Successfully stopped task: job3 (sleep 600)","task_id":"job3"}')
    tb.user(notice('job2', 'completed'))
    tb.user(notice('job1', 'running'))
    tb.assistant('All three started; the build is done.')
    const { events, t } = parse(tb)
    const st = liveState(events, t.done, tb.clock + 60_000)
    expect(st.running.map(r => r.id)).toEqual(['job1'])
    expect(st.running[0]?.desc).toBe('run job1')
    expect(st.running[0]?.out).toBe('/tmp/tasks/job1.output')
    const text = renderState(st, [])
    expect(text.startsWith('=== WHERE THINGS STAND (')).toBe(true)
    expect(text).toContain(`- shell job "run job1" (id job1), started ${fmtTime(Date.parse('2026-01-01T09:03:00Z'))}, output /tmp/tasks/job1.output`)
    expect(text).not.toContain('job2')
  })

  test("an agent that stopped to wait on its own background work still runs until it's really done", () => {
    const tb = new TranscriptBuilder()
    tb.user('gather the data')
    tb.assistant('', [{ id: 'a1', name: 'Agent', input: { description: 'Gather the data', prompt: 'p', run_in_background: true } }])
    tb.result('a1', 'Async agent launched successfully.\nagentId: ag77 (use SendMessage with to: \'ag77\')')
    tb.user('<task-notification>\n<task-id>ag77</task-id>\n<status>completed</status>\n<summary>Agent "Gather the data" is waiting on its own background work</summary>\n</task-notification>')
    tb.assistant('Still going.')
    let p = parse(tb)
    expect(liveState(p.events, p.t.done, tb.clock + 60_000).running.map(r => r.id)).toEqual(['ag77'])
    tb.user('<task-notification>\n<task-id>ag77</task-id>\n<status>completed</status>\n<summary>Agent "Gather the data" finished</summary>\n</task-notification>')
    tb.assistant('Done.')
    p = parse(tb)
    expect(liveState(p.events, p.t.done, tb.clock + 60_000).running.length).toBe(0)
  })

  test('an agent: a notice that lands off the chain (a queued one) ends it; a later message to it starts it again', () => {
    const tb = new TranscriptBuilder()
    tb.user('look into it')
    tb.assistant('', [{ id: 'a1', name: 'Agent', input: { description: 'Find the slow query', prompt: 'p', run_in_background: true } }])
    tb.result('a1', 'Async agent launched successfully.\nagentId: ag42 (use SendMessage with to: \'ag42\')')
    tb.assistant('It runs.')
    const queued = JSON.stringify({ type: 'queue-operation', operation: 'enqueue', timestamp: new Date(tb.clock + 30_000).toISOString(), content: notice('ag42', 'completed') })
    let p = parse(tb, [queued])
    expect(liveState(p.events, p.t.done, tb.clock + HOUR).running.length).toBe(0)
    tb.clock += 60_000
    tb.assistant('', [{ id: 's1', name: 'SendMessage', input: { to: 'ag42', message: 'one more thing' } }])
    tb.result('s1', '{"success":true,"message":"Resuming agent ag42","resumedAgentId":"ag42"}')
    p = parse(tb, [queued])
    const st = liveState(p.events, p.t.done, tb.clock + HOUR)
    expect(st.running.map(r => [r.kind, r.id, r.desc])).toEqual([['agent', 'ag42', 'Find the slow query']])
    expect(renderState(st, [])).toContain(`, resumed ${fmtTime(tb.clock)}`)
    // A week with no sign of life: the session was most likely closed since, so it is left out.
    expect(liveState(p.events, p.t.done, tb.clock + 6 * 24 * HOUR).running.length).toBe(1)
    expect(liveState(p.events, p.t.done, tb.clock + 8 * 24 * HOUR).running.length).toBe(0)
  })

  test('a monitor past its timeout and a task_status end are not running', () => {
    const tb = new TranscriptBuilder()
    tb.user('watch the log')
    tb.assistant('', [{ id: 'm1', name: 'Monitor', input: { command: 'tail -f x.log', description: 'watch x.log', timeout_ms: 600000 } }])
    tb.result('m1', 'Monitor started (task mon1, timeout 600000ms). You will be notified on each event.')
    bgBash(tb, 'job9', 'make')
    const status = JSON.stringify({ type: 'attachment', uuid: 'att1', parentUuid: tb.rows[tb.rows.length - 1]?.uuid, timestamp: new Date(tb.clock + 1000).toISOString(), attachment: { type: 'task_status', taskId: 'job9', status: 'completed' } })
    const { events, t } = parse(tb, [status])
    expect(liveState(events, t.done, tb.clock + 60_000).running.map(r => r.id)).toEqual(['mon1'])
    expect(liveState(events, t.done, tb.clock + 20 * 60_000).running.length).toBe(0)
  })

  test('schedules: listed until cancelled; a one-shot past its time is gone', () => {
    const tb = new TranscriptBuilder()
    tb.user('remind me')
    tb.assistant('', [{ id: 'c1', name: 'CronCreate', input: { cron: '*/30 * * * *', prompt: 'check the build', recurring: true } }])
    tb.result('c1', 'Scheduled recurring task cr1 (*/30 * * * *). Session-only (not written to disk, dies when Claude exits).')
    tb.assistant('', [{ id: 'c2', name: 'CronCreate', input: { cron: '0 10 1 1 *', prompt: 'say hi', recurring: false } }])
    tb.result('c2', 'Scheduled one-shot task cr2 (0 10 1 1 *). Next run: Jan 1 10:00am. Session-only (not written to disk, dies when Claude exits).')
    tb.assistant('', [{ id: 'c3', name: 'CronCreate', input: { cron: '0 * * * *', prompt: 'gone soon', recurring: true } }])
    tb.result('c3', 'Scheduled recurring task cr3 (0 * * * *). Session-only.')
    tb.assistant('', [{ id: 'c4', name: 'CronDelete', input: { id: 'cr3' } }])
    tb.result('c4', 'Cancelled job cr3.')
    const { events, t } = parse(tb)
    const early = new Date(2026, 0, 1, 9, 30).getTime()
    expect(liveState(events, t.done, early).scheduled.map(c => c.id)).toEqual(['cr1', 'cr2'])
    expect(liveState(events, t.done, early + 2 * HOUR).scheduled.map(c => c.id)).toEqual(['cr1'])
    const text = renderState(liveState(events, t.done, early), [])
    expect(text).toContain('- recurring "*/30 * * * *" (job cr1)')
    expect(text).toContain(': check the build')
    expect(cronNext('Nov 4 5:02am', Date.parse('2026-11-01T00:00:00Z'))).toBe(new Date(2026, 10, 4, 5, 2).getTime())
    expect(cronNext('soon', 0)).toBe(undefined)
  })

  test('questions in the last reply count only while the user has not typed since', () => {
    const tb = new TranscriptBuilder()
    tb.user('set it up')
    tb.assistant('Done.\n\nShould I also turn on the nightly backup? Or keep it manual for now?')
    let p = parse(tb)
    expect(liveState(p.events, p.t.done, tb.clock).asked).toEqual(['Should I also turn on the nightly backup?', 'Or keep it manual for now?'])
    tb.user('yes please')
    p = parse(tb)
    expect(liveState(p.events, p.t.done, tb.clock).asked).toEqual([])
    expect(questionsIn('Run `ls?` here.\n\n```\nwhat?\n```\n\nok? Is this the right folder?')).toEqual(['Is this the right folder?'])
  })

  test("Claude Code's own list after a later compaction: a launch not on it is over, one on it stays; a new version means a restart", () => {
    const tb = new TranscriptBuilder()
    tb.user('start both')
    bgBash(tb, 'jobA', 'serve')
    bgBash(tb, 'jobB', 'build')
    const lastUuid = (): string => tb.rows[tb.rows.length - 1]?.uuid as string
    const at = (ms: number): string => new Date(ms).toISOString()
    const b = tb.clock + 3600_000
    const rows = [
      JSON.stringify({ type: 'system', subtype: 'compact_boundary', uuid: 'cb1', parentUuid: null, logicalParentUuid: lastUuid(), timestamp: at(b) }),
      JSON.stringify({ type: 'attachment', uuid: 'st1', parentUuid: 'cb1', timestamp: at(b + 200), attachment: { type: 'task_status', taskId: 'jobA', status: 'running' } }),
      JSON.stringify({ type: 'user', uuid: 'u-after', parentUuid: 'st1', timestamp: at(b + 60_000), message: { role: 'user', content: 'how is it going?' } }),
    ]
    let p = parse(tb, rows)
    expect(liveState(p.events, p.t.done, b + 120_000, p.t.marks, p.t.marks.results).running.map(r => r.id)).toEqual(['jobA'])
    // Still alive at that compaction, so a week of silence counts from there.
    expect(liveState(p.events, p.t.done, b + 6 * 24 * HOUR, p.t.marks, p.t.marks.results).running.map(r => r.id)).toEqual(['jobA'])
    rows.push(JSON.stringify({ type: 'user', uuid: 'u-new', parentUuid: 'u-after', version: '9.9.9', timestamp: at(b + 2 * HOUR), message: { role: 'user', content: 'back again' } }))
    p = parse(tb, rows.slice(0, 2).concat([rows[2]!.replace('"type":"user"', '"type":"user","version":"1.0.0"'), rows[3]!]))
    expect(liveState(p.events, p.t.done, b + 3 * HOUR, p.t.marks, p.t.marks.results).running.length).toBe(0)
  })

  test('the result of one of several parallel calls sits off the chain and still counts; quoted launch text does not', () => {
    const tb = new TranscriptBuilder()
    tb.user('two at once')
    const a1 = tb.assistant('', [{ id: 'p1', name: 'Bash', input: { command: 'serve', description: 'the server', run_in_background: true } }])
    tb.assistant('', [{ id: 'p2', name: 'Bash', input: { command: 'cat log.txt' } }])
    const t = tb.clock
    // p1's result hangs off its own call; the chain runs through p2's.
    const off = JSON.stringify({ type: 'user', uuid: 'r-p1', parentUuid: a1, timestamp: new Date(t + 1000).toISOString(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'p1', content: 'Command running in background with ID: srv1. Output is being written to: /tmp/srv1.output' }] } })
    tb.result('p2', 'old log\n[12:00 result] Command running in background with ID: fake1. Output is being written to: /tmp/fake1.output\nmore')
    tb.assistant('Started.')
    // The file goes on from the chain's last row after the off-chain one.
    const next = JSON.stringify({ type: 'assistant', uuid: 'z1', parentUuid: tb.rows[tb.rows.length - 1]?.uuid, timestamp: new Date(t + 120_000).toISOString(), message: { role: 'assistant', content: [{ type: 'text', text: 'Both started.' }] } })
    const { events, t: tx } = parse(tb, [off, next])
    expect(liveState(events, tx.done, t + 60_000).running.length).toBe(0)
    expect(liveState(events, tx.done, t + 60_000, tx.marks, tx.marks.results).running.map(r => [r.id, r.desc])).toEqual([['srv1', 'the server']])
  })

  test('nothing to say: no block at all', () => {
    const st: State = { now: 0, running: [], scheduled: [], edited: [], asked: [] }
    expect(renderState(st, [])).toBe('')
  })
})

describe('git status', () => {
  test("the session's own files, new or changed; untracked folders; a count of the rest; branch and ahead", () => {
    const edited = [{ path: 'C:\\dev\\app\\src\\a.ts' }, { path: 'C:/dev/app/new/b.ts' }, { path: '/c/dev/app/README.md' }, { path: 'C:/dev/other/x.ts' }]
    const out = ['## dev...origin/dev [ahead 2]', ' M src/a.ts', '?? new/', ' M lib/c.ts', '?? tmp/', 'A  docs/d.md', ''].join('\n')
    const r = parseGitStatus('C:/dev/app', out, edited)
    expect(r.branch).toBe('dev')
    expect(r.ahead).toBe(2)
    expect(r.mine).toEqual([{ path: 'src/a.ts', isNew: false }, { path: 'new/b.ts', isNew: true }])
    expect(r.others).toBe(3)
    const text = renderState({ now: 0, running: [], scheduled: [], edited: [], asked: [] }, [r, parseGitStatus('C:/dev/other', '## main\n', edited)])
    expect(text).toContain('- C:/dev/app (branch dev): changed by this session: src/a.ts, new/b.ts (new); 3 other changes; 2 commits not pushed')
    expect(text).toContain('- C:/dev/other (branch main): nothing uncommitted')
  })

  test('repo roots: the nearest folder with .git, each looked up once', async () => {
    const asked: string[] = []
    const has = async (d: string): Promise<boolean> => {
      asked.push(d)
      return d === 'C:/dev/app' || d === 'C:/dev/lib'
    }
    const roots = await repoRoots([{ path: 'C:\\dev\\app\\src\\a.ts' }, { path: 'C:/dev/app/src/b.ts' }, { path: 'C:/dev/lib/x.ts' }, { path: 'C:/tmp/y.txt' }], has)
    expect(roots).toEqual(['C:/dev/app', 'C:/dev/lib'])
    expect(asked.filter(d => d === 'C:/dev/app/src').length).toBe(1)
  })

  test('a path written the long way round (scratch/../../dev/app) names the repo by its real path', async () => {
    const edited = [{ path: 'C:/Users/u/Temp/scratch/../../../../dev/app/src/a.ts' }, { path: 'C:/dev/app/./src/b.ts' }]
    const roots = await repoRoots(edited, async d => d === 'C:/dev/app')
    expect(roots).toEqual(['C:/dev/app'])
    const st = parseGitStatus('C:/dev/app', '## main\n M src/a.ts\n M src/b.ts\n', edited)
    expect(st.mine.map(f => f.path)).toEqual(['src/a.ts', 'src/b.ts'])
    expect(st.others).toBe(0)
  })
})

describe("the user's words", () => {
  test('typed text is kept whole however long; only pasted text is shortened', () => {
    const typed = 'word '.repeat(2000)
    expect(userShown(typed)).toBe(typed)
    const pasted = 'p'.repeat(PASTE_MAX + 500)
    const shown = userShown(`my note\n<pasted_content id="a1">${pasted}</pasted_content id="a1">\nand more`)
    expect(shown.startsWith('my note\n<pasted_content id="a1">' + 'p'.repeat(600) + '\n...[650 chars of pasted text cut]...\n')).toBe(true)
    expect(shown.endsWith('p'.repeat(250) + '</pasted_content id="a1">\nand more')).toBe(true)
    expect(userShown('<pasted_content>short</pasted_content>')).toBe('<pasted_content>short</pasted_content>')
  })

  test('a long typed message reaches the history whole, in front of every summary tier', { options: { budgetTokens: 15000, skipBuiltinSummary: false, compactWaitSeconds: 120, quickCompactMax: 0 } }, async ($, on) => {
    const tb = new TranscriptBuilder()
    const long = 'Request 1: here is everything I want. ' + Array.from({ length: 300 }, (_, i) => `point ${i}`).join(', ') + '. THE END.'
    tb.turn(1, long, 'Done with request 1. ' + 'Note '.repeat(300))
    for (let i = 2; i <= 30; i++) tb.turn(i, `Request ${i}: please handle item ${i}. ` + 'Detail '.repeat(30), `Done with request ${i}. ` + 'Note '.repeat(300))
    world(on, { files: { [TPATH]: tb.jsonl() } })
    on('session.compact', (_, e) => coreLike(2)(e))
    const r = await compactSeen($, { trigger: 'auto', messages: tb.messages })
    const text = r.messages?.[0]?.text ?? ''
    expect(text).toContain(long)
    expect(text).not.toContain('chars cut]')
  })
})

describe('the state block in the history', () => {
  const OPTS = { budgetTokens: 15000, skipBuiltinSummary: false, compactWaitSeconds: 120, quickCompactMax: 0 }
  const session = (): TranscriptBuilder => {
    const tb = new TranscriptBuilder()
    // Recent rows: a launch silent for twelve hours is left out.
    tb.clock = Date.now() - 3 * HOUR
    for (let i = 1; i <= 20; i++) tb.turn(i, `Request ${i}: please handle item ${i}. ` + 'Detail '.repeat(20), `Done with request ${i}. ` + 'Note '.repeat(300))
    tb.user('Request 21: start the long run in the background')
    bgBash(tb, 'bgjob7', 'python long_run.py')
    tb.assistant('Started. Want me to post the numbers when it ends?')
    return tb
  }

  test('a running job and an open question show at the end of the history, from the transcript alone', { options: OPTS }, async ($, on) => {
    const tb = session()
    world(on, { files: { [TPATH]: tb.jsonl() } })
    on('session.compact', (_, e) => coreLike(2)(e))
    const r = await compactSeen($, { trigger: 'auto', messages: tb.messages })
    const text = r.messages?.[0]?.text ?? ''
    const i = text.indexOf('=== WHERE THINGS STAND (')
    expect(i > 0).toBe(true)
    expect(text.slice(i)).toContain('- shell job "run bgjob7" (id bgjob7)')
    expect(text.slice(i)).toContain('- Want me to post the numbers when it ends?')
    expect(text).toMatch(/Times are local \(UTC[+-]\d\d:\d\d\)\./)
  })

  test('switched off: no block', { options: { ...OPTS, stateBlock: false } }, async ($, on) => {
    const tb = session()
    world(on, { files: { [TPATH]: tb.jsonl() } })
    on('session.compact', (_, e) => coreLike(2)(e))
    const r = await compactSeen($, { trigger: 'auto', messages: tb.messages })
    expect(r.messages?.[0]?.text).not.toContain('WHERE THINGS STAND')
  })
})

/** Just the engine calls naturalCompact, setUp, checkStale and log use, over an in-memory file map. */
function fakeEngine(o: { refuse?: string; pluginRoot?: string; files?: Map<string, string> }): { $: EngineInterface; sent: string[]; toasts: string[]; files: Map<string, string> } {
  const files = o.files ?? new Map<string, string>()
  const sent: string[] = []
  const toasts: string[] = []
  const key = (p: string): string => p.replace(/\\/g, '/').replace(/^[A-Za-z]:/, '')
  const enoent = (p: string): Error => new Error(`ENOENT ${p}`)
  const $ = {
    session: {
      id: async () => 'sess-1',
      compact: async () => {
        if (o.refuse !== undefined) throw new Error(o.refuse)
        return { messages: [] }
      },
    },
    command: { run: async (a: { command: string }) => { sent.push(a.command); return {} } },
    process: { hookEnv: async () => ({ CLAUDE_PLUGIN_DATA: DATA, ...(o.pluginRoot ? { CLAUDE_PLUGIN_ROOT: o.pluginRoot } : {}) }) },
    fs: {
      stat: async (p: string) => {
        if (!files.has(key(p))) throw enoent(p)
        return { kind: 'file', size: 1, mtimeMs: 1, isLink: false, version: 1 }
      },
      read: async (p: string) => {
        const t = files.get(key(p))
        if (t === undefined) throw enoent(p)
        return t
      },
      write: async (p: string, text: string) => {
        files.set(key(p), text)
      },
    },
    ui: { toast: (t: string) => { toasts.push(t) } },
  }
  return { $: $ as unknown as EngineInterface, sent, toasts, files }
}

const logRowsOf = (files: Map<string, string>): Record<string, unknown>[] =>
  (files.get(`${DATA}/logs/sess-1.jsonl`) ?? '').split('\n').filter(Boolean).map(l => JSON.parse(l) as Record<string, unknown>)

describe('compacting at a natural break', () => {
  const HEADLESS = 'HooksError: x: $.session.compact: not available in a headless (-p / SDK) session yet: compaction here runs inside a turn (a /compact prompt); catch it and carry on'

  test('a session that compacts directly: no /compact prompt', async () => {
    const f = fakeEngine({})
    const s = newSess({ ...DEFAULTS })
    await setUp(f.$, s)
    await naturalCompact(f.$, s)
    expect(f.sent).toEqual([])
    expect(logRowsOf(f.files).length).toBe(0)
  })

  test('headless or SDK (the VS Code extension): the refusal is logged once, then /compact is sent; switched off it waits', async () => {
    const f = fakeEngine({ refuse: HEADLESS })
    const s = newSess({ ...DEFAULTS })
    await setUp(f.$, s)
    await naturalCompact(f.$, s)
    await naturalCompact(f.$, s)
    expect(f.sent).toEqual(['compact', 'compact'])
    expect(logRowsOf(f.files).filter(x => x.event === 'natural-break-direct-refused').map(x => x.fallback)).toEqual(['command'])
    const off = newSess({ ...DEFAULTS, naturalBreakCommand: false })
    await setUp(f.$, off)
    await naturalCompact(f.$, off)
    expect(f.sent.length).toBe(2)
  })

  test('any other refusal is logged and nothing else is tried', async () => {
    const f = fakeEngine({ refuse: 'compaction already running' })
    const s = newSess({ ...DEFAULTS })
    await setUp(f.$, s)
    await naturalCompact(f.$, s)
    expect(f.sent).toEqual([])
    expect(logRowsOf(f.files).map(x => [x.event, x.stage])).toEqual([['natural-break-error', 'session.compact']])
  })

  test('a /compact the user typed is logged as theirs', { options: { budgetTokens: 15000, skipBuiltinSummary: false } }, async ($, on) => {
    const tb = longSession(20)
    const w = world(on, { files: { [TPATH]: tb.jsonl() } })
    on('session.compact', (_, e) => coreLike(2)(e))
    await compactSeen($, { trigger: 'manual', messages: tb.messages })
    expect(logRowsOf(w.files).find(x => x.event === 'compact')?.startedBy).toBe('user')
  })
})

describe('an update while the session runs', () => {
  test('the old version says so once, the log rows carry the version', async () => {
    const root = '/plugins/cache/bc/0.1.8'
    const f = fakeEngine({ pluginRoot: root, files: new Map([[`${root}/.claude-plugin/plugin.json`, '{"name":"better-compaction","version":"0.1.8"}']]) })
    const s = newSess({ ...DEFAULTS })
    await setUp(f.$, s)
    expect(s.version).toBe('0.1.8')
    await checkStale(f.$, s)
    expect(f.toasts.length).toBe(0)
    f.files.set(`${root}/.orphaned_at`, '1')
    await checkStale(f.$, s)
    await checkStale(f.$, s)
    expect(f.toasts).toEqual(['better-compaction was updated, but this session still runs 0.1.8. Restart the session to use the new version.'])
    expect(logRowsOf(f.files).map(r => [r.event, r.version])).toEqual([['stale-version', '0.1.8']])
  })
})
