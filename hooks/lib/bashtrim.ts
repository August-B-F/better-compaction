// Shrinks oversized Bash output before the model reads it: the start, error-looking lines from the
// part that was cut, and the end. The full output is saved to a file first, and its path is put in
// the trimmed output so the model can read the rest when it needs it.

import { ERR_RE } from './text'

export type Trimmed = { stdout: string; stderr: string; keptChars: number; totalChars: number }

function cutLine(s: string, n: number): string {
  return s.length > n ? s.slice(0, n) + ` ...[+${s.length - n} chars]` : s
}

/** Trims one stream to about `budget` characters: ~30% head, ~20% error lines from the middle, ~50% tail. */
export function trimStream(s: string, budget: number, savedPath: string): string {
  if (s.length <= budget) return s
  const hb = Math.floor(budget * 0.3)
  const eb = Math.floor(budget * 0.2)
  const tb = budget - hb - eb
  let headEnd = hb
  const nlHead = s.lastIndexOf('\n', hb)
  if (nlHead > hb * 0.5) headEnd = nlHead + 1
  let tailStart = s.length - tb
  const nlTail = s.indexOf('\n', tailStart)
  if (nlTail !== -1 && nlTail < tailStart + tb * 0.5) tailStart = nlTail + 1
  const head = s.slice(0, headEnd)
  const middle = s.slice(headEnd, tailStart)
  const tail = s.slice(tailStart)
  // Lines before the middle's first line (a head cut mid-line continues into the middle).
  const firstLineNo = head.split('\n').length - 1
  const midLines = middle.split('\n')
  const picked: string[] = []
  let used = 0
  let more = 0
  midLines.forEach((l, i) => {
    if (!ERR_RE.test(l)) return
    const row = `  line ${firstLineNo + i + 1}: ${cutLine(l.trim(), 300)}`
    if (used + row.length + 1 > eb) {
      more++
      return
    }
    picked.push(row)
    used += row.length + 1
  })
  const cutNote = `\n... [${midLines.length} lines (${middle.length} chars) cut here; full output: ${savedPath}]\n`
  const errNote = picked.length > 0
    ? `[error-looking lines from the cut part${more > 0 ? ` (${more} more not shown)` : ''}:]\n${picked.join('\n')}\n...\n`
    : ''
  return head + cutNote + errNote + tail
}

/**
 * Trims stdout and stderr when together they are over `triggerChars`; undefined when they fit.
 * The kept size is 60% of the trigger, shared between the streams by their sizes.
 */
export function trimBashOutput(stdout: string, stderr: string, triggerChars: number, savedPath: string): Trimmed | undefined {
  const total = stdout.length + stderr.length
  if (total <= triggerChars) return undefined
  const keep = Math.floor(triggerChars * 0.6)
  // A small stream (up to a fifth of what is kept) stays whole; the other gets the rest.
  let outBudget: number
  let errBudget: number
  if (stderr.length <= keep * 0.2) {
    errBudget = stderr.length
    outBudget = keep - errBudget
  } else if (stdout.length <= keep * 0.2) {
    outBudget = stdout.length
    errBudget = keep - outBudget
  } else {
    outBudget = Math.floor(keep * (stdout.length / total))
    errBudget = keep - outBudget
  }
  const header = `[Output trimmed to fit: ${total} chars in all. Full output saved to ${savedPath} (read it for the rest). Shown: the start, error-looking lines from the cut part, and the end.]\n`
  const out = header + trimStream(stdout, outBudget, savedPath)
  const err = trimStream(stderr, errBudget, savedPath)
  return { stdout: out, stderr: err, keptChars: out.length + err.length, totalChars: total }
}

/** The saved file's content: both streams, labelled. */
export function fullOutputFile(command: string, stdout: string, stderr: string): string {
  return `$ ${command}\n\n--- stdout ---\n${stdout}\n--- stderr ---\n${stderr}\n`
}
