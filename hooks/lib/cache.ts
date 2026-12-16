// Summary cache on disk: one small JSON file per block, keyed by a hash of the summariser, the prompt
// version and the block's content. Shared by every session on the machine (the same block in a
// resumed or branched session is not summarised twice). Files untouched for `retentionDays` are
// removed by cleanup().

import type { EngineInterface } from 'claude-code'
import type { Tiers } from './summaries'

export type Rec = Tiers & { v: 1; by: string; t: number }

const isRec = (x: unknown): x is Rec => {
  if (x === null || typeof x !== 'object') return false
  const r = x as Record<string, unknown>
  return r.v === 1 && typeof r.light === 'string' && typeof r.heavy === 'string' && typeof r.line === 'string' && typeof r.t === 'number'
}

export function joinPath(...parts: string[]): string {
  return parts.map((p, i) => (i === 0 ? p.replace(/[\\/]+$/, '') : p.replace(/^[\\/]+|[\\/]+$/g, ''))).filter(Boolean).join('/')
}

export type CacheState = {
  readonly root: string | undefined
  readonly mem: Map<string, Rec>
  readonly listed: Map<string, { names: Set<string>; at: number }>
}

export function newCache(root: string | undefined): CacheState {
  return { root, mem: new Map(), listed: new Map() }
}

function cacheDir(c: CacheState, key: string): string {
  return joinPath(c.root as string, 'summaries', key.slice(0, 2))
}

/** Names in a cache folder, listed at most once a minute. */
async function cacheNames($: EngineInterface, c: CacheState, key: string, now: number): Promise<Set<string>> {
  const d = cacheDir(c, key)
  const hit = c.listed.get(d)
  if (hit && now - hit.at < 60000) return hit.names
  let names = new Set<string>()
  try {
    names = new Set((await $.fs.list(d)).map(x => x.name))
  } catch {
    // folder not there yet
  }
  c.listed.set(d, { names, at: now })
  return names
}

export async function cacheGet($: EngineInterface, c: CacheState, key: string, now: number): Promise<Rec | undefined> {
  const m = c.mem.get(key)
  if (m !== undefined) return m
  if (c.root === undefined) return undefined
  const names = await cacheNames($, c, key, now)
  if (!names.has(`${key}.json`)) return undefined
  try {
    const r: unknown = JSON.parse(await $.fs.read(`${cacheDir(c, key)}/${key}.json`))
    if (!isRec(r)) return undefined
    c.mem.set(key, r)
    return r
  } catch {
    return undefined
  }
}

export async function cachePut($: EngineInterface, c: CacheState, key: string, tiers: Tiers, by: string, now: number): Promise<void> {
  const rec: Rec = { v: 1, by, light: tiers.light, heavy: tiers.heavy, line: tiers.line, t: now }
  c.mem.set(key, rec)
  if (c.root === undefined) return
  await $.fs.write(`${cacheDir(c, key)}/${key}.json`, JSON.stringify(rec))
  c.listed.get(cacheDir(c, key))?.names.add(`${key}.json`)
}

/** Re-stamps entries a compaction used when they are older than half the retention, so they stay. */
export async function cacheTouch($: EngineInterface, c: CacheState, keys: readonly string[], retentionDays: number, now: number): Promise<number> {
  if (c.root === undefined) return 0
  let n = 0
  for (const k of keys) {
    const r = c.mem.get(k)
    if (r === undefined || now - r.t < (retentionDays * 86400000) / 2) continue
    const fresh: Rec = { ...r, t: now }
    c.mem.set(k, fresh)
    await $.fs.write(`${cacheDir(c, k)}/${k}.json`, JSON.stringify(fresh))
    n++
  }
  return n
}

/**
 * Removes files older than `retentionDays` (by modification time) from the plugin's folders:
 * summaries/<xx>/, bash-output/<session>/ and logs/. Returns how many were removed.
 */
export async function cleanup($: EngineInterface, root: string, retentionDays: number, now: number): Promise<number> {
  const cutoff = now - retentionDays * 86400000
  let removed = 0
  const sweep = async (dir: string, depth: number): Promise<void> => {
    let entries
    try {
      entries = await $.fs.list(dir)
    } catch {
      return
    }
    for (const x of entries) {
      const p = `${dir}/${x.name}`
      if (x.kind === 'dir' && depth > 0) {
        await sweep(p, depth - 1)
        try {
          if ((await $.fs.list(p)).length === 0) await $.fs.remove(p)
        } catch {
          // in use or not empty
        }
      } else if (x.kind === 'file' && x.mtimeMs > 0 && x.mtimeMs < cutoff) {
        try {
          await $.fs.remove(p)
          removed++
        } catch {
          // in use
        }
      }
    }
  }
  await sweep(joinPath(root, 'summaries'), 1)
  await sweep(joinPath(root, 'bash-output'), 1)
  await sweep(joinPath(root, 'logs'), 0)
  return removed
}
