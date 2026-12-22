import { describe, expect, test } from 'claude-code/testing'
import { makeBlockEvents, makeBlocks, rawLength } from '../hooks/lib/blocks'
import { capText, shortInput, stubFirstLast } from '../hooks/lib/text'
import { assistantEvent, buildStretches, MARKER, Transcript, userEvent, type Ev } from '../hooks/lib/transcript'
import { TranscriptBuilder } from './fixtures'

describe('stubs and one-line inputs', () => {
  test('a short result is kept whole', () => {
    expect(stubFirstLast('Bash', 'hello\n', false)).toBe('[Bash result] hello')
    expect(stubFirstLast('Read', '', false)).toBe('[Read result: empty]')
  })

  test('a long result keeps size, line count, first two and last two lines', () => {
    const text = Array.from({ length: 50 }, (_, i) => `line ${i} ` + 'x'.repeat(10)).join('\n')
    const s = stubFirstLast('Bash', text, false)
    expect(s.startsWith(`[Bash result: ${text.length} chars, 50 lines] line 0 xxxxxxxxxx | line 1 xxxxxxxxxx ... line 48`)).toBe(true)
    expect(s.endsWith('line 49 xxxxxxxxxx')).toBe(true)
  })

  test('an error keeps the first error-looking line and the last line', () => {
    const s = stubFirstLast('Bash', 'starting\nTypeError: x is undefined\n  at foo\ndone', true)
    expect(s).toBe('[Bash ERROR, 48 chars] TypeError: x is undefined ... done')
  })

  test('tool inputs on one line', () => {
    expect(shortInput('Bash', { command: 'ls -la', description: 'list' })).toBe('ls -la  # list')
    expect(shortInput('Read', { file_path: '/a/b.ts', offset: 10 })).toBe('/a/b.ts offset=10')
    expect(shortInput('Edit', { file_path: 'f.ts', old_string: 'abc', new_string: "it's" })).toBe('f.ts (replace 3 chars with 4 chars: "it\'s")')
  })

  test('capText keeps 60% head and 40% tail', () => {
    expect(capText('abcdefghij', 5)).toBe('abc\n...[5 chars cut]...\nij')
  })
})

describe('transcript parsing', () => {
  test('rows become events; bookkeeping lines and the plugin\'s own history message are skipped', () => {
    const tb = new TranscriptBuilder()
    tb.user('hello there')
    tb.assistant('hi', [{ id: 't1', name: 'Read', input: { file_path: '/x.ts' } }])
    tb.result('t1', 'file body')
    tb.user(`${MARKER}\nold rebuilt history`)
    tb.assistant('done')
    const t = new Transcript()
    const text = tb.jsonl()
    // Fed in two pieces, cut mid-line.
    t.feed(text.slice(0, 100))
    t.feed(text.slice(100), true)
    const ev = t.chain().flatMap(r => r.events)
    expect(ev.map(e => e.kind)).toEqual(['user', 'assistant', 'tool_use', 'tool_result', 'assistant'])
    expect(ev[2]?.s4).toBe('[tool Read] /x.ts')
    expect(ev[3]?.s4).toBe('[Read result] file body')
  })

  test('stretches split at compactions, and the kept copies move to the newer stretch', () => {
    const tb = new TranscriptBuilder()
    tb.turn(1, 'first request', 'first answer')
    const keepA = tb.user('second request')
    const keepB = tb.assistant('second answer')
    tb.boundary('built-in summary text')
    tb.copyKept([keepA, keepB])
    tb.turn(3, 'third request', 'third answer')
    const t = new Transcript()
    t.feed(tb.jsonl(), true)
    const { stretches, copiesMatched } = buildStretches(t.chain())
    expect(stretches.length).toBe(2)
    expect(copiesMatched).toEqual([2])
    expect(stretches[0]?.map(e => e.kind)).toEqual(['user', 'assistant', 'tool_use', 'tool_result', 'assistant'])
    expect(stretches[1]?.[0]?.s4).toContain('second request')
    expect(stretches[1]?.some(e => e.s4.includes('built-in summary'))).toBe(false)
  })
})

describe('the walk back through the transcript', () => {
  const parse = (tb: TranscriptBuilder, rows = tb.rows): { t: Transcript; s4: string[] } => {
    const t = new Transcript()
    t.feed(rows.map(r => JSON.stringify(r)).join('\n') + '\n', true)
    return { t, s4: buildStretches(t.chain()).stretches.flat().map(e => e.s4.trim()) }
  }

  test('every result of parallel tool calls shows, also those beside the chain, each once', () => {
    const calls = ['one', 'two', 'three'].map(x => ({ id: `p-${x}`, name: 'Bash', input: { command: `echo ${x}` }, result: `result ${x}` }))
    // The result written last carries the conversation on: with the first call's last, the calls after it are off the chain too.
    for (const order of [[0, 1, 2], [2, 1, 0], [1, 2, 0]]) {
      const tb = new TranscriptBuilder()
      tb.user('run all three')
      tb.parallel(calls, order)
      tb.assistant('All three ran.')
      const { t, s4 } = parse(tb)
      expect(t.chain().length).toBeLessThan(tb.rows.length)
      for (const x of ['one', 'two', 'three']) {
        expect(s4.filter(l => l === `[tool Bash] echo ${x}`).length).toBe(1)
        expect(s4.filter(l => l === `[Bash result] result ${x}`).length).toBe(1)
        expect(s4.indexOf(`[Bash result] result ${x}`)).toBeGreaterThan(s4.indexOf(`[tool Bash] echo ${x}`))
      }
      expect(s4[s4.length - 1]).toContain('All three ran.')
    }
  })

  test("the kept messages of this plugin's own compaction: tool results still linked to the calls before it don't hide the compaction", () => {
    const tb = new TranscriptBuilder()
    tb.turn(1, 'first request here', 'Done one.')
    tb.turn(2, 'second request here', 'Done two.')
    const kept = tb.rows.slice(-3).map(r => r.uuid as string) // the call, its result, the reply
    const oldCall = kept[0] as string
    tb.boundary(`${MARKER}\nrebuilt history`)
    const n = tb.rows.length
    tb.copyKept(kept)
    ;(tb.rows[n + 1] as { parentUuid: string }).parentUuid = oldCall
    tb.turn(3, 'third request here', 'Done three.')
    const { t, s4 } = parse(tb)
    const { stretches } = buildStretches(t.chain())
    expect(stretches.length).toBe(2)
    expect(s4.filter(l => l.includes('Done two.')).length).toBe(1)
    expect(s4.filter(l => l.includes('echo check-2')).length).toBe(1)
    expect(s4.filter(l => l.includes('first request here')).length).toBe(1)
  })

  test('a row that never reached the file: the walk goes on from the row before it', () => {
    const tb = new TranscriptBuilder()
    for (let i = 1; i <= 3; i++) tb.turn(i, `request number ${i}`, `Done ${i}.`)
    const lost = tb.rows.findIndex(r => JSON.stringify(r).includes('tool2') && r.type === 'user')
    const { s4 } = parse(tb, tb.rows.filter((_, i) => i !== lost))
    expect(s4.filter(l => l.includes('request number')).length).toBe(3)
  })

  test('rows written again under the same id after a compaction do not end the walk', () => {
    const tb = new TranscriptBuilder()
    tb.turn(1, 'first request here', 'Done one.')
    tb.turn(2, 'second request here', 'Done two.')
    const tail = tb.rows.slice(-2)
    tb.boundary('summary')
    const sum = tb.rows[tb.rows.length - 1]?.uuid as string
    const again = tail.map((r, i) => ({ ...r, parentUuid: i === 0 ? sum : (tail[i - 1]?.uuid as string) }))
    const after = { type: 'user', uuid: 'later', parentUuid: again[1]?.uuid, timestamp: '2026-01-01T12:00:00Z', message: { role: 'user', content: 'and now this' } }
    const { s4 } = parse(tb, [...tb.rows, ...again, after])
    expect(s4.filter(l => l.includes('first request here')).length).toBe(1)
    expect(s4.filter(l => l.includes('Done two.')).length).toBe(1)
  })
})

describe('blocks', () => {
  const u = (t: string, queued = false): Ev => userEvent('x', t, 0, queued)
  const a = (t: string): Ev => assistantEvent('x', t)

  test('one block per typed user turn; a message sent while the agent worked stays in its turn', () => {
    const big = 'y'.repeat(4000)
    const ev = [u('one ' + big), a('r1'), u('queued', true), a('r2'), u('two ' + big), a('r3')]
    const blocks = makeBlockEvents(ev)
    expect(blocks.length).toBe(2)
    expect(blocks[0]?.length).toBe(4)
  })

  test('a turn over 40,000 characters is cut into parts', () => {
    const ev = [u('start'), ...Array.from({ length: 9 }, (_, i) => a(`part ${i} ` + 'z'.repeat(9000)))]
    const blocks = makeBlockEvents(ev)
    expect(blocks.length).toBe(3)
    for (const b of blocks) expect(rawLength(b) <= 40000 || b.length === 1).toBe(true)
  })

  test('tiny turns are merged until 3,000 characters', () => {
    const ev = Array.from({ length: 10 }, (_, i) => [u(`q${i}`), a(`a${i}`)]).flat()
    expect(makeBlockEvents(ev).length).toBe(1)
  })

  test('the newest block of the live session is not final', () => {
    const big = 'w'.repeat(4000)
    const blocks = makeBlocks([[u('1' + big), a('x')], [u('2' + big), a('y'), u('3' + big)]], true)
    expect(blocks.map(b => [b.stretch, b.isFinal])).toEqual([[0, true], [1, true], [1, false]])
    expect(blocks[1]?.uv.startsWith('USER (verbatim): 2')).toBe(true)
  })
})
