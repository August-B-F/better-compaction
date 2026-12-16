import { describe, expect, test } from 'claude-code/testing'
import { trimBashOutput, trimStream } from '../hooks/lib/bashtrim'
import { DATA, world } from './fixtures'

const bigOutput = (n: number): string =>
  Array.from({ length: n }, (_, i) => (i === Math.floor(n / 2) ? `ERROR: disk full at step ${i}` : `step ${i} ok ` + '.'.repeat(40))).join('\n')

describe('trimming long Bash output', () => {
  test('under the limit nothing changes', () => {
    expect(trimBashOutput('short', '', 10000, '/p')).toBe(undefined)
  })

  test('start, error lines from the cut part, end, and the saved path', () => {
    const out = bigOutput(2000)
    const t = trimBashOutput(out, '', 10000, '/saved/full.txt')
    if (t === undefined) throw new Error('not trimmed')
    expect(t.stdout.startsWith('[Output trimmed to fit: ')).toBe(true)
    expect(t.stdout).toContain('/saved/full.txt')
    expect(t.stdout).toContain('step 0 ok')
    expect(t.stdout).toContain('step 1999 ok')
    expect(t.stdout).toContain('line 1001: ERROR: disk full at step 1000')
    expect(t.keptChars < 7000).toBe(true)
  })

  test('a small stderr stays whole', () => {
    const t = trimBashOutput(bigOutput(2000), 'warning: x', 10000, '/p')
    expect(t?.stderr).toBe('warning: x')
  })

  test('one huge line is cut by characters', () => {
    const s = trimStream('x'.repeat(50000), 3000, '/p')
    expect(s.length < 3300).toBe(true)
  })
})

describe('the PostToolUse hook', () => {
  test('replaces what the model sees and saves the full output', { options: { bashTrimChars: 10000 } }, async ($, on) => {
    const w = world(on, { scratchpad: '/scratch' })
    on('classic.PostToolUse', () => ({}))
    const stdout = bigOutput(2000)
    const r = await $.classic.PostToolUse({
      tool_name: 'Bash',
      tool_input: { command: 'make all' },
      tool_response: { stdout, stderr: '', interrupted: false },
      tool_use_id: 'toolu_1',
    })
    const upd = r.updatedToolOutput as { stdout: string; interrupted: boolean }
    expect(upd.stdout).toContain('/scratch/bash-output/toolu_1.txt')
    expect(upd.interrupted).toBe(false)
    expect(w.files.get('/scratch/bash-output/toolu_1.txt')).toContain('$ make all')
    expect(w.files.get('/scratch/bash-output/toolu_1.txt')).toContain('step 1999 ok')
  })

  test('without a scratchpad the copy goes to the data folder', async ($, on) => {
    const w = world(on)
    on('classic.PostToolUse', () => ({}))
    await $.classic.PostToolUse({ tool_name: 'Bash', tool_input: { command: 'x' }, tool_response: { stdout: bigOutput(2000), stderr: '' }, tool_use_id: 't2' })
    expect(w.files.has(`${DATA}/bash-output/sess-1/t2.txt`)).toBe(true)
  })

  test('short output, other tools, output Claude Code already saved, and the switch off are left alone', { options: { bashTrim: true } }, async ($, on) => {
    world(on)
    on('classic.PostToolUse', () => ({}))
    const small = await $.classic.PostToolUse({ tool_name: 'Bash', tool_input: {}, tool_response: { stdout: 'ok', stderr: '' }, tool_use_id: 'a' })
    expect(small.updatedToolOutput).toBe(undefined)
    const read = await $.classic.PostToolUse({ tool_name: 'Read', tool_input: {}, tool_response: { stdout: bigOutput(2000) }, tool_use_id: 'b' })
    expect(read.updatedToolOutput).toBe(undefined)
    const saved = await $.classic.PostToolUse({ tool_name: 'Bash', tool_input: {}, tool_response: { stdout: bigOutput(2000), stderr: '', persistedOutputPath: '/x' }, tool_use_id: 'c' })
    expect(saved.updatedToolOutput).toBe(undefined)
  })

  test('switched off', { options: { bashTrim: false } }, async ($, on) => {
    world(on)
    on('classic.PostToolUse', () => ({}))
    const r = await $.classic.PostToolUse({ tool_name: 'Bash', tool_input: {}, tool_response: { stdout: bigOutput(2000), stderr: '' }, tool_use_id: 'd' })
    expect(r.updatedToolOutput).toBe(undefined)
  })
})
