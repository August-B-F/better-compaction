// The layout's floor: one line per closed stretch, shown under its header and never dropped, so a
// long session's oldest stretches keep at least a sentence once their blocks no longer fit.

import type { Block } from './blocks'
import { firstWords, scriptTiers } from './summaries'

/** Part of the cache key: a new version writes every floor line again. */
export const FLOOR_VERSION = 'f1'

export const FLOOR_SYS =
  "You write the one line that stands for a whole stretch of a long Claude Code session, after the stretch's details " +
  "were dropped from the agent's memory. The input lists every request in the stretch in order (the user's words, " +
  'cut), each with the first sentence of the final reply. Write one or two plain sentences, at most 45 words in all: ' +
  'what the stretch was about, what got done or decided, and the names or numbers that matter most. Say nothing about ' +
  'the input itself (cut requests, short or missing replies). Plain text only, no preamble, no lists, no headings.'

const flat = (s: string): string => s.replace(/\s+/g, ' ').trim()

/** The block's user messages as one line, without the 'USER (verbatim):' tags. */
function userWords(b: Block): string {
  return flat(b.uv.replace(/USER( \(while agent worked\))? \(verbatim\): /g, ' | ')).replace(/^\| /, '')
}

/** What the model reads for one stretch (also the cache key's content). */
export function floorInput(bs: readonly Block[]): string {
  return bs
    .map(b => {
      const u = userWords(b)
      const r = scriptTiers(b.events).line
      return (u ? `REQUEST: ${u.slice(0, 300)}${u.length > 300 ? ' ...' : ''}\n` : '') + `REPLY: ${r}`
    })
    .join('\n\n')
}

/**
 * The floor line without a model: the start of each request, cut to 45 words. A stretch with no typed
 * request (only background notices or kept messages) lists the start of its replies instead, so every
 * older stretch gets a line.
 */
export function scriptFloorLine(bs: readonly Block[]): string {
  const asks = bs.map(userWords).filter(Boolean).map(u => firstWords(u, 8))
  const all = asks.length > 0
    ? 'Requests: ' + asks.join('; ')
    : 'Replies: ' + bs.map(b => scriptTiers(b.events).line).filter(l => l && l !== '(no reply text)').map(l => firstWords(l, 8)).join('; ')
  if (all === 'Replies: ') return ''
  const cut = firstWords(all, 45)
  return cut.length < all.length ? cut + ' ...' : all
}

/** The model's answer as one line, at most 70 words. */
export function cleanFloorLine(text: string): string {
  const t = flat(text).replace(/^in short:\s*/i, '')
  const cut = firstWords(t, 70)
  return cut.length < t.length ? cut + ' ...' : t
}
