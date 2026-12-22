// Entry point. Wires the hooks to the engine:
//   session.compact      swap Claude Code's summary for the rebuilt history (falls back to it on any error)
//   session.append       put the rebuilt history into Claude Code's summary row as it is stored
//   session.state idle   prepare summaries, then compact at a natural break when the context is nearly full
//   classic.PostToolUse  trim oversized Bash output (full output saved to a file); nudge background prep
//   session.start        daily cleanup of old cache files, prep for a resumed session, the recall tool
//   tool.call recall     search every earlier conversation (index in <data>/recall, built in the background);
//                        answered at tool.call, so this read-only search asks no permission

import type { EngineInterface, Register, Timer } from 'claude-code'
import { fullOutputFile, trimBashOutput } from './lib/bashtrim'
import { joinPath } from './lib/cache'
import { readConfig } from './lib/config'
import { assembleSkip, checkStale, compactHook, kickCatchUp, log, maybeCleanup, newSess, onIdle, prepare, setUp, takeSwap, type Sess } from './lib/engine'
import { engineFs, projectsDirOf, recall, RECALL_DESCRIPTION, RECALL_SCHEMA, RECALL_TOOL, updateIndex, type RecallInput } from './lib/recall'

const RECALL_FULL = `mcp__better-compaction__${RECALL_TOOL}`

/** Where the recall index lives and which transcripts it reads. */
type RecallState = { isBuilding: boolean; isComplete: boolean; filesLeft: number; lastBuild: number }

async function recallPaths($: EngineInterface, s: Sess): Promise<{ dir: string; projects: string; own: string } | undefined> {
  await setUp($, s)
  if (s.root === undefined) return undefined
  const own = (await $.session.info()).transcriptPath
  if (!own) return undefined
  return { dir: joinPath(s.root, 'recall'), projects: projectsDirOf(own), own }
}

/** Builds the index in 20 s slices, 5 s apart (a minute while another session holds the lock), until all is read. */
function buildIndex($: EngineInterface, s: Sess, rs: RecallState): void {
  if (rs.isBuilding) return
  rs.isBuilding = true
  rs.lastBuild = Date.now()
  const step = async (): Promise<void> => {
    try {
      const where = await recallPaths($, s)
      if (where === undefined) {
        rs.isBuilding = false
        return
      }
      const u = await updateIndex(engineFs($), where.dir, where.projects, { maxMs: 20000 })
      if (!u.isLocked) rs.filesLeft = u.filesLeft
      if (u.isDone) {
        rs.isComplete = true
        rs.isBuilding = false
        return
      }
      $.clock.after(u.isLocked ? 60000 : 5000, () => void step())
    } catch (err) {
      rs.isBuilding = false
      await log($, s, { event: 'recall-index-error', error: err instanceof Error ? err.message : String(err) })
    }
  }
  void step()
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v : undefined)

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)

async function bashSavePath($: EngineInterface, s: Sess, toolUseId: string): Promise<string | undefined> {
  const name = `${toolUseId.replace(/[^\w.-]/g, '_')}.txt`
  const { scratchpadDir } = await $.session.info()
  if (scratchpadDir) return joinPath(scratchpadDir, 'bash-output', name)
  await setUp($, s)
  if (s.root !== undefined) return joinPath(s.root, 'bash-output', s.sessionId.replace(/[^\w.-]/g, '_'), name)
  return undefined
}

/** If the summary row never came through session.append, the model has Claude Code's summary only: say so. */
function watchSwap($: EngineInterface, s: Sess): void {
  const sw = s.swap
  if (sw === undefined) return
  $.clock.after(20000, () => {
    if (s.swap !== sw) return
    s.swap = undefined
    $.ui.toast("Compaction: the rebuilt history didn't reach the summary row, Claude Code's own summary is in use")
    void log($, s, { event: 'swap-missed', waitedMs: Date.now() - sw.at })
  })
}

export const register: Register = (on, options) => {
  const s = newSess(readConfig(options))

  const rs: RecallState = { isBuilding: false, isComplete: false, filesLeft: -1, lastBuild: 0 }

  on('session.start', async ($, e, next) => {
    const r = await next(e)
    if (s.cfg.recall) {
      await $.tool
        .register({ name: RECALL_TOOL, description: RECALL_DESCRIPTION, inputSchema: RECALL_SCHEMA, isDeferred: false, isReadOnly: true, isConcurrencySafe: true })
        .catch(() => undefined)
      $.clock.after(10000, () => buildIndex($, s, rs))
    }
    if (s.cfg.enabled) {
      $.clock.after(3000, () => {
        void (async () => {
          await setUp($, s)
          await checkStale($, s).catch(() => undefined)
          await maybeCleanup($, s).catch(() => undefined)
          await prepare($, s, 'start')
        })()
      })
    }
    return r
  })

  // If the hook throws or runs out of time, Claude Code's own result is used as it is. In skip mode
  // after the tail step, that result covers the tail only, so the history built before it goes in
  // front. The log line is written afterwards, off the hook's clock.
  on('session.compact', async ($, e, next) => {
    const r = await compactHook($, e, next, s)
    watchSwap($, s)
    return r
  })
    .catch(async ($, e, next) => {
      const why = next.error
      const reason = why.kind === 'timeout' ? 'hook-timeout' : 'hook-error'
      const pending = s.pendingSkip
      s.pendingSkip = undefined
      $.clock.after(0, () => {
        void (async () => {
          await setUp($, s).catch(() => undefined)
          await log($, s, { event: 'fallback', trigger: e.trigger, reason, error: why.message ?? null, ...(pending ? { mode: 'skip', stage: 'catch' } : {}) })
        })()
      })
      if (next.called && pending !== undefined) {
        const tailOnly = await next(e)
        if (tailOnly.skip === undefined) {
          try {
            const r = assembleSkip(pending, tailOnly, s)
            watchSwap($, s)
            kickCatchUp($, s)
            return r
          } catch {
            return tailOnly
          }
        }
        return tailOnly
      }
      $.ui.toast(`Compaction: kept Claude Code's own summary (${reason}); details in the plugin log`)
      return next(e)
    })

  // Claude Code's summary row is the one the screen shows collapsed: the model gets our history in it.
  on('session.append', { door: 'compaction' }, async ($, e, next) => {
    if (s.swap === undefined || e.agentId !== undefined || e.message.type !== 'user') return next(e)
    const text = e.message.content.map(b => (b.type === 'text' ? b.text : '')).join('')
    const to = takeSwap(s, text)
    if (to === undefined) return next(e)
    return next({ ...e, message: { ...e.message, content: [{ type: 'text', text: to }] } })
  }).catch(($, e, next) => next(e))

  on('tool.call', { tool: RECALL_FULL }, async ($, e) => {
    const where = await recallPaths($, s)
    if (where === undefined) return { deny: 'recall has no data folder or transcript path in this session' }
    // This session's newest messages first, quickly; the rest comes from the background build.
    await updateIndex(engineFs($), where.dir, where.projects, { maxMs: 3000, only: where.own }).catch(() => undefined)
    const a = e as unknown as Record<string, unknown>
    const input: RecallInput = { query: str(a.query), since: str(a.since), until: str(a.until), who: str(a.who), scope: str(a.scope), open: str(a.open) }
    const status = rs.isComplete ? '' : `(The index is still being built${rs.filesLeft > 0 ? `, ${rs.filesLeft} transcript(s) left` : ''}, so some older sessions may be missing.)`
    const text = await recall(engineFs($), where.dir, input, s.sessionId, status)
    if (!rs.isComplete && !rs.isBuilding) buildIndex($, s, rs)
    return { result: text }
  })

  let idleTimer: Timer | undefined
  on('session.state', async ($, e, next) => {
    const r = await next(e)
    if (e.status === 'idle' && s.cfg.enabled) {
      if (s.isSetUp) void checkStale($, s).catch(() => undefined)
      idleTimer?.cancel()
      idleTimer = $.clock.after(1500, () => void onIdle($, s))
    }
    if (e.status === 'idle' && s.cfg.recall && Date.now() - rs.lastBuild > 300000) buildIndex($, s, rs)
    return r
  })

  on('classic.PostToolUse', async ($, e, next) => {
    const r = await next(e)
    const cfg = s.cfg
    if (!cfg.enabled) return r
    if (e.agent_id === undefined && !s.prep.isRunning && Date.now() - s.prep.lastStart > 60000) {
      s.prep.lastStart = Date.now()
      $.clock.after(0, () => void prepare($, s, 'busy'))
    }
    if (!cfg.bashTrim || e.tool_name !== 'Bash' || r.updatedToolOutput !== undefined || r.block !== undefined) return r
    const resp = e.tool_response
    if (!isObj(resp) || typeof resp.stdout !== 'string') return r
    if (resp.isImage || resp.backgroundTaskId || resp.persistedOutputPath || resp.rawOutputPath) return r
    const stdout = resp.stdout
    const stderr = typeof resp.stderr === 'string' ? resp.stderr : ''
    if (stdout.length + stderr.length <= cfg.bashTrimChars) return r
    const path = await bashSavePath($, s, e.tool_use_id)
    if (path === undefined) return r
    const command = isObj(e.tool_input) && typeof e.tool_input.command === 'string' ? e.tool_input.command : ''
    try {
      await $.fs.write(path, fullOutputFile(command, stdout, stderr))
    } catch {
      return r // no saved copy, no trimming
    }
    const t = trimBashOutput(stdout, stderr, cfg.bashTrimChars, path)
    if (t === undefined) return r
    await setUp($, s)
    await log($, s, { event: 'bash-trim', totalChars: t.totalChars, keptChars: t.keptChars })
    return { ...r, updatedToolOutput: { ...resp, stdout: t.stdout, stderr: t.stderr } }
  }).catch(($, e, next) => next(e))
}
