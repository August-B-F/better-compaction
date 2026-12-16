// A small local log: one JSON line per event in <data folder>/logs/<session id>.jsonl. It holds
// counts, timings and reasons only, never conversation text. Writes are serialised and the file is
// kept under maxLines (oldest lines dropped).

import type { EngineInterface } from 'claude-code'
import { joinPath } from './cache'

export type LogState = {
  lines: string[]
  chain: Promise<void>
  isLoaded: boolean
  path: string | undefined
  readonly maxLines: number
}

export function newLog(maxLines = 400): LogState {
  return { lines: [], chain: Promise.resolve(), isLoaded: false, path: undefined, maxLines }
}

export function setLogTarget(l: LogState, root: string | undefined, sessionId: string): void {
  const p = root === undefined ? undefined : joinPath(root, 'logs', `${sessionId.replace(/[^\w.-]/g, '_')}.jsonl`)
  if (p !== l.path) {
    l.path = p
    l.isLoaded = false
    l.lines = []
  }
}

/** Appends one line (with a timestamp) and writes the file; never throws. */
export function logWrite($: EngineInterface, l: LogState, row: Record<string, unknown>): Promise<void> {
  const line = JSON.stringify({ at: new Date().toISOString(), ...row })
  l.chain = l.chain.then(async () => {
    const p = l.path
    if (p === undefined) return
    if (!l.isLoaded) {
      l.isLoaded = true
      try {
        l.lines = (await $.fs.read(p)).split('\n').filter(Boolean)
      } catch {
        l.lines = []
      }
    }
    l.lines.push(line)
    if (l.lines.length > l.maxLines) l.lines = l.lines.slice(-Math.floor(l.maxLines * 0.75))
    await $.fs.write(p, l.lines.join('\n') + '\n')
  }).catch(() => undefined)
  return l.chain
}
