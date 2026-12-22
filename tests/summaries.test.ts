import { describe, expect, test } from 'claude-code/testing'
import { assistantEvent, toolResultEvent, toolUseEvent, userEvent } from '../hooks/lib/transcript'
import { toBlock, type Block } from '../hooks/lib/blocks'
import { cleanFloorLine, floorInput, scriptFloorLine } from '../hooks/lib/floor'
import { batches, cutAtSentence, HEAVY_SYS, keyTokens, LIGHT_SYS, LINE_SYS, scriptTiers, splitMarked, summarizeWithModel, type CompleteFn } from '../hooks/lib/summaries'
import { defaultModel } from './fixtures'

describe('model answers', () => {
  test("'=== BLOCK n ===' sections are parsed; a merged 'n-m' section is given to each", () => {
    const m = splitMarked('=== BLOCK 1 ===\nfirst\n\n=== BLOCK 2-3 ===\nshared\n=== BLOCK 4 ===\nlast')
    expect([...m.entries()]).toEqual([[1, 'first'], [2, 'shared'], [3, 'shared'], [4, 'last']])
  })

  test('batches keep order and stay under the limit', () => {
    expect(batches([30, 30, 30, 100, 10], 60)).toEqual([[0, 1], [2], [3], [4]])
  })

  test('light in batches, a dropped block retried alone, then heavy and line from the light text', async () => {
    const items = [0, 1, 2].map(i => ({ id: `k${i}`, raw: `raw block ${i} ` + 'r'.repeat(100), s4: `s4 ${i}` }))
    const calls: { system: string; prompt: string }[] = []
    const complete: CompleteFn = async req => {
      calls.push(req)
      // The first light answer leaves block 2 out.
      if (req.system === LIGHT_SYS && calls.length === 1) return { text: '=== BLOCK 1 ===\nL0\n\n=== BLOCK 3 ===\nL2', usage: { input_tokens: 10, output_tokens: 5 } }
      return { text: defaultModel(req.system, req.prompt), usage: { input_tokens: 10, output_tokens: 5 } }
    }
    const out = await summarizeWithModel(items, complete)
    expect(calls.filter(c => c.system === LIGHT_SYS).length).toBe(2)
    expect(calls[1]?.prompt).toContain('raw block 1')
    expect(out.done.get('k0')?.light).toBe('L0')
    expect(out.done.get('k1')?.light).toBe('LIGHT summary of block 1.')
    expect(out.done.get('k2')?.heavy).toBe('HEAVY summary of block 3.')
    expect(calls.find(c => c.system === HEAVY_SYS)?.prompt).toContain('=== BLOCK 1 ===\nL0')
    expect([...out.done.values()].every(t => t.standIn.length === 0)).toBe(true)
    expect(out.stats.inputTokens).toBe(10 * calls.length)
  })

  test("a block's text put under the block before it: both are asked for again alone", async () => {
    const items = [0, 1, 2].map(i => ({ id: `k${i}`, raw: `raw block ${i} ` + 'r'.repeat(4000), s4: `s4 ${i}` }))
    const long = 'word '.repeat(60).trim()
    const prompts: string[] = []
    const complete: CompleteFn = async req => {
      if (req.system !== LIGHT_SYS) return { text: defaultModel(req.system, req.prompt) }
      prompts.push(req.prompt)
      if (prompts.length === 1) return { text: `=== BLOCK 1 ===\n${long} and also block two\n=== BLOCK 2 ===\n(empty block)\n=== BLOCK 3 ===\n${long}` }
      return { text: `=== BLOCK 1 ===\nALONE ${long}` }
    }
    const out = await summarizeWithModel(items, complete)
    expect(prompts.length).toBe(3)
    expect(prompts[1]).toContain('raw block 0')
    expect(prompts[2]).toContain('raw block 1')
    expect(out.done.get('k0')?.light.startsWith('ALONE')).toBe(true)
    expect(out.done.get('k1')?.light.startsWith('ALONE')).toBe(true)
    expect(out.done.get('k2')?.light).toBe(long)
  })

  test('a short answer for a short block is fine, and a failed second try keeps the first answer', async () => {
    let n = 0
    const complete: CompleteFn = async req => {
      if (req.system !== LIGHT_SYS) return { text: defaultModel(req.system, req.prompt) }
      n++
      return n === 1 ? { text: '=== BLOCK 1 ===\nshort one\n=== BLOCK 2 ===\nshort two' } : { error: 'api-error' }
    }
    const out = await summarizeWithModel([{ id: 'a', raw: 'raw', s4: 's' }, { id: 'b', raw: 'r'.repeat(4000), s4: 's' }], complete)
    expect(n).toBe(3)
    expect(out.done.get('a')?.light).toBe('short one')
    expect(out.done.get('b')?.light).toBe('short two')
  })

  test('a block whose light summary fails gets the stand-ins and no more calls', async () => {
    let n = 0
    const complete: CompleteFn = async () => {
      n++
      return { error: 'api-error' }
    }
    const out = await summarizeWithModel([{ id: 'k', raw: 'raw', s4: 'one two three four' }], complete)
    expect(n).toBe(2)
    const t = out.done.get('k')
    expect(t?.light).toBe('one two three four')
    expect(t?.standIn).toEqual(['light', 'heavy', 'line'])
  })

  test('tiers known from an earlier try are not asked for again', async () => {
    const calls: string[] = []
    const complete: CompleteFn = async req => {
      calls.push(req.system)
      return { text: defaultModel(req.system, req.prompt) }
    }
    const out = await summarizeWithModel([{ id: 'k', raw: 'raw', s4: 's', known: { light: 'L', heavy: 'H' } }], complete)
    expect(calls).toEqual([LINE_SYS])
    expect(out.done.get('k')).toEqual({ light: 'L', heavy: 'H', line: 'LINE summary of block 1.', standIn: [] })
  })

  test('a deadline leaves whole batches done, not every block half done', async () => {
    // 40,000 characters each: two batches of one block.
    const items = [0, 1].map(i => ({ id: `k${i}`, raw: 'r'.repeat(40000), s4: `s4 ${i}` }))
    let n = 0
    let isOver = false
    const complete: CompleteFn = async req => {
      if (++n === 3) isOver = true
      return { text: defaultModel(req.system, req.prompt) + (req.system === LIGHT_SYS ? ' word'.repeat(30) : '') }
    }
    const out = await summarizeWithModel(items, complete, { concurrency: 1, isExpired: () => isOver })
    expect(n).toBe(3)
    expect(out.done.get('k0')?.standIn).toEqual([])
    expect(out.undone).toEqual(['k1'])
  })

  test('nothing is started once time is up', async () => {
    const out = await summarizeWithModel([{ id: 'k', raw: 'raw', s4: 's' }], async () => ({ text: 'x' }), { isExpired: () => true })
    expect(out.done.size).toBe(0)
    expect(out.undone).toEqual(['k'])
  })
})

describe('script summaries (no model call)', () => {
  const events = [
    userEvent('a', 'Please fix the build. Keep tabs, never spaces.', 0, false),
    assistantEvent('b', 'Looking at the build first.'),
    toolUseEvent('b', 't1', 'Bash', { command: 'npm run build' }),
    toolResultEvent('c', 't1', 'Bash', 'TypeError: cannot read x\n at src/app.ts:10', true, 0),
    toolUseEvent('d', 't2', 'Edit', { file_path: 'src/app.ts', old_string: 'a', new_string: 'b' }),
    toolUseEvent('d', 't3', 'Bash', { command: 'npm run build' }),
    assistantEvent('e', 'Fixed it: src/app.ts read a field before it was set. The build now passes in 12 s. I also checked NODE_ENV and https://example.com/docs for the flag.'),
  ]

  test('light: user and assistant text verbatim, tools dropped, one tools line', () => {
    const t = scriptTiers(events)
    expect(t.light).toContain('### USER:\nPlease fix the build. Keep tabs, never spaces.')
    expect(t.light).toContain('### ASSISTANT:\nLooking at the build first.')
    expect(t.light).not.toContain('TypeError')
    expect(t.light.endsWith('[tools used: Bash x2, Edit | touched: npm run build; src/app.ts]')).toBe(true)
  })

  test('heavy: last reply cut at a sentence boundary near 60 words, plus key tokens', () => {
    const t = scriptTiers(events)
    expect(t.heavy.startsWith('Fixed it: src/app.ts read a field before it was set. The build now passes in 12 s.')).toBe(true)
    expect(t.heavy).toContain('Key: TypeError')
    expect(t.heavy).toContain('NODE_ENV')
  })

  test('line: first sentence of the last reply, at most 25 words', () => {
    expect(scriptTiers(events).line).toBe('Fixed it: src/app.ts read a field before it was set.')
    const long = assistantEvent('x', Array.from({ length: 40 }, (_, i) => `w${i}`).join(' ') + '.')
    expect(scriptTiers([long]).line.split(' ').length).toBe(26) // 25 words and ' ...'
  })

  test('helpers', () => {
    expect(cutAtSentence('One two. Three four five. Six.', 4)).toBe('One two.')
    expect(keyTokens('Error in /etc/app.conf after 30 s with RETRY_LIMIT set; see https://x.io/a.', 8)).toEqual(['https://x.io/a', '/etc/app.conf', 'RETRY_LIMIT', '30 s'])
  })
})

describe('floor lines', () => {
  const blk = (uv: string, reply: string): Block => toBlock([userEvent('u', uv, 0, false), assistantEvent('a', reply)], 0, true)

  test('the script line lists the start of each request, cut to 45 words', () => {
    const bs = Array.from({ length: 12 }, (_, i) => blk(`Request ${i} please do the thing with many extra words here`, 'Done.'))
    const line = scriptFloorLine(bs)
    expect(line.startsWith('Requests: Request 0 please do the thing with many; Request 1')).toBe(true)
    expect(line.endsWith(' ...')).toBe(true)
    expect(line.split(' ').length <= 46).toBe(true)
  })

  test('a stretch with no typed request gets a script line from its replies, so no older stretch is left without one', () => {
    const bs = [toBlock([assistantEvent('a1', 'The merge finished cleanly. All 40 tests pass.')], 0, true), toBlock([assistantEvent('a2', 'Agent two reported back with the numbers for the run.')], 0, true)]
    expect(scriptFloorLine(bs)).toBe('Replies: The merge finished cleanly.; Agent two reported back with the numbers for')
    expect(scriptFloorLine([toBlock([toolUseEvent('a3', 't1', 'Bash', { command: 'ls' })], 0, true)])).toBe('Replies: [tools used: Bash | touched: ls]')
    expect(scriptFloorLine([])).toBe('')
  })

  test("the model's input has each request and the reply's first sentence; the answer becomes one line", () => {
    const input = floorInput([blk('Fix the build.', 'The build works again. Two tests were stale.')])
    expect(input).toBe('REQUEST: Fix the build.\nREPLY: The build works again.')
    expect(cleanFloorLine('In short: Fixed the\n build,  then shipped.')).toBe('Fixed the build, then shipped.')
  })
})
