// Entry point. Wires the hooks to the engine:
//   session.compact      swap Claude Code's summary for the rebuilt history (falls back to it on any error)
//   session.append       put the rebuilt history into Claude Code's summary row as it is stored
//   session.state idle   prepare summaries, then compact at a natural break when the context is nearly full
//   classic.PostToolUse  trim oversized Bash output (full output saved to a file); nudge background prep
//   session.start        daily cleanup of old cache files, prep for a resumed session

import type { EngineInterface, Register, Timer } from 'claude-code'
import { fullOutputFile, trimBashOutput } from './lib/bashtrim'
import { joinPath } from './lib/cache'
import { readConfig } from './lib/config'
import { assembleSkip, compactHook, log, maybeCleanup, newSess, onIdle, prepare, setUp, takeSwap, type Sess } from './lib/engine'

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

  on('session.start', async ($, e, next) => {
    const r = await next(e)
    if (s.cfg.enabled) {
      $.clock.after(3000, () => {
        void (async () => {
          await setUp($, s)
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

  let idleTimer: Timer | undefined
  on('session.state', async ($, e, next) => {
    const r = await next(e)
    if (e.status === 'idle' && s.cfg.enabled) {
      idleTimer?.cancel()
      idleTimer = $.clock.after(1500, () => void onIdle($, s))
    }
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
