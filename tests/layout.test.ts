import { describe, expect, test } from 'claude-code/testing'
import { fmtRange, fmtTime } from '../hooks/lib/text'
import { assignByAge, fitLayout, HDR_TIERS, layoutLength, renderLayout, S4_SHARE, type LayoutBlock } from '../hooks/lib/layout'

const CPT = 2.4

/** n blocks, each with a cleaned log of `s4Chars` characters and summaries of fixed sizes. */
function blocks(n: number, s4Chars: number, stretchOf: (i: number) => number = () => 0): LayoutBlock[] {
  return Array.from({ length: n }, (_, i) => ({
    stretch: stretchOf(i),
    s4: `block ${i} ` + 's'.repeat(Math.max(0, s4Chars - 8)),
    uv: `USER (verbatim): ask ${i}`,
    light: `light ${i} ` + 'l'.repeat(300),
    heavy: `heavy ${i} ` + 'h'.repeat(80),
    line: `line ${i}`,
  }))
}

describe('tier assignment by age', () => {
  test('S4 below a, light below 2a, short below 4a, one-line beyond (age = S4 size of everything newer)', () => {
    // 10 blocks of 2400 chars = 1000 tokens each; with a = 2500.5: ages 0,1000,2000 -> S4; 3000..5000 -> light
    // (< 5001); 6000..9000 -> short (< 10002); none beyond.
    const asg = assignByAge(blocks(10, 2400), 2500.5, CPT)
    expect(asg.slice().reverse()).toEqual(['S4', 'S4', 'S4', 'light', 'light', 'light', 'heavy', 'heavy', 'heavy', 'heavy'])
    const asg2 = assignByAge(blocks(10, 2400), 1000.5, CPT)
    expect(asg2.slice().reverse()).toEqual(['S4', 'S4', 'light', 'heavy', 'heavy', 'line', 'line', 'line', 'line', 'line'])
  })

  test('the newest block is S4 even at the smallest boundary', () => {
    expect(assignByAge(blocks(3, 2400), 0.5, CPT)).toEqual(['line', 'line', 'S4'])
  })
})

describe('budget fitting', () => {
  test('picks the largest boundary whose layout fits, and nothing bigger fits', () => {
    const bl = blocks(40, 2400)
    const budget = 9000
    const fit = fitLayout(bl, budget, CPT, 0)
    expect(fit.tokens <= budget).toBe(true)
    expect(fit.dropped).toBe(0)
    // The next boundary up (one more block of S4 age) must not fit.
    const bigger = assignByAge(bl, fit.a + 1000, CPT)
    expect(Math.floor(layoutLength(bl, bigger, 0, HDR_TIERS) / CPT) > budget).toBe(true)
    // The rendered text has exactly the computed length.
    expect(renderLayout(bl, fit.assign, 0, HDR_TIERS).length).toBe(layoutLength(bl, fit.assign, 0, HDR_TIERS))
  })

  test('everything fits: all S4', () => {
    const fit = fitLayout(blocks(3, 240), 45000, CPT, 0)
    expect(fit.assign).toEqual(['S4', 'S4', 'S4'])
  })

  test('when even one-line summaries are too big, the oldest blocks are dropped', () => {
    const bl = blocks(400, 2400)
    const fit = fitLayout(bl, 2000, CPT, 0)
    expect(fit.dropped > 0).toBe(true)
    expect(fit.assign[0]).toBe(null)
    expect(fit.assign[fit.dropped]).toBe('line')
    expect(fit.tokens <= 2000).toBe(true)
  })

  test('a long session keeps its newest blocks as cleaned log and drops old blocks, instead of making everything one line', () => {
    // 300 blocks of 1,000 tokens whose long user messages make even the one-line tier far too big for the budget.
    const bl = blocks(300, 2400).map(b => ({ ...b, uv: 'USER (verbatim): ' + 'u'.repeat(1500) }))
    const fit = fitLayout(bl, 30000, CPT, 0)
    expect(fit.tokens <= 30000).toBe(true)
    expect(fit.dropped > 0).toBe(true)
    expect(fit.assign.slice(0, fit.dropped).every(t => t === null)).toBe(true)
    expect(fit.assign.filter(t => t === 'S4').length >= 5).toBe(true)
    expect(fit.assign[299]).toBe('S4')
    expect(fit.a <= S4_SHARE * 30000).toBe(true)
  })

  test('a session that fits with enough cleaned log keeps the plain fit (nothing dropped)', () => {
    const fit = fitLayout(blocks(40, 2400), 45000, CPT, 0)
    expect(fit.dropped).toBe(0)
    expect(fit.a >= S4_SHARE * 45000).toBe(true)
  })

  test('the floor: a line under each older stretch header, counted in the size, kept when every block of its stretch is dropped', () => {
    const bl = blocks(20, 2400, i => (i < 10 ? 0 : 1))
    const floor = ['what stretch one covered']
    const fit = fitLayout(bl, 300, CPT, 1, HDR_TIERS, floor)
    expect(fit.assign.slice(0, 10).every(t => t === null)).toBe(true)
    expect(fit.tokens <= 300).toBe(true)
    const text = renderLayout(bl, fit.assign, 1, HDR_TIERS, floor)
    expect(text).toContain('compacted 1 time(s) before the newest stretch) #####\nIn short: what stretch one covered\n')
    expect(text).not.toContain('In short: undefined')
    expect(layoutLength(bl, fit.assign, 1, HDR_TIERS, floor)).toBe(text.length)
    // A single stretch in the history still gets its header when it has a floor line.
    const one = renderLayout(bl.slice(0, 10), bl.slice(0, 10).map(() => 'line'), 1, HDR_TIERS, floor)
    expect(one).toContain('#####\nIn short: what stretch one covered')
    expect(renderLayout(bl.slice(0, 10), bl.slice(0, 10).map(() => 'line'), 1, HDR_TIERS)).not.toContain('#####')
    // Without the floor the same budget fits more blocks: the floor's line was paid for.
    expect(fitLayout(bl, 300, CPT, 1).dropped <= fit.dropped).toBe(true)
  })

  test('short and one-line blocks carry the user message verbatim; stretch headers when there are several', () => {
    const bl = blocks(6, 2400, i => (i < 3 ? 0 : 1))
    const text = renderLayout(bl, ['line', 'heavy', 'light', 'S4', 'S4', 'S4'], 1, HDR_TIERS)
    expect(text.startsWith(HDR_TIERS)).toBe(true)
    expect(text).toContain('##### Stretch 1 of the session (compacted 1 time(s) before the newest stretch) #####')
    expect(text).toContain('##### Stretch 2 of the session (the newest stretch) #####')
    expect(text).toContain('--- Block 1 (one-line summary) ---\nUSER (verbatim): ask 0\nline 0')
    expect(text).toContain('--- Block 2 (short summary) ---\nUSER (verbatim): ask 1\nheavy 1')
    expect(text).toContain('--- Block 3 (summary) ---\nlight 2')
    expect(text).toContain('--- Block 4 (cleaned log: user and assistant text verbatim, tool output as stubs) ---\nblock 3')
  })

  test('dates: a time range on each stretch header, a time on each block; a long user message in front of the summary too', () => {
    const t = (i: number): number => Date.parse('2026-03-01T08:00:00Z') + i * 3600_000
    const bl = blocks(6, 2400, i => (i < 3 ? 0 : 1)).map((b, i) => ({ ...b, t0: t(i), t1: t(i) + 600_000, uvLong: i === 2 }))
    const assign = ['line', 'heavy', 'light', 'light', 'S4', 'S4'] as const
    const text = renderLayout(bl, [...assign], 1, HDR_TIERS)
    expect(text).toContain(`##### Stretch 1 of the session (${fmtRange(t(0), t(2) + 600_000)}, compacted 1 time(s) before the newest stretch) #####`)
    expect(text).toContain(`##### Stretch 2 of the session (${fmtRange(t(3), t(5) + 600_000)}, the newest stretch) #####`)
    expect(text).toContain(`--- Block 1, ${fmtTime(t(0))} (one-line summary) ---\nUSER (verbatim): ask 0\nline 0`)
    expect(text).toContain(`--- Block 3, ${fmtTime(t(2))} (summary) ---\nUSER (verbatim): ask 2\nlight 2`)
    expect(text).toContain(`--- Block 4, ${fmtTime(t(3))} (summary) ---\nlight 3`)
    expect(layoutLength(bl, [...assign], 1, HDR_TIERS)).toBe(text.length)
    expect(fmtRange(t(0), t(0) + 86400_000 * 2).split(' to ').length).toBe(2)
  })
})
