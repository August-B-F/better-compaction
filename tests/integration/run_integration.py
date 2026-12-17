"""Integration test: real headless Claude Code sessions with the plugin loaded for the session only.

What it checks
  1. A chain of three compactions (the first at a natural break when the context is past the
     configured share, the next two with /compact), then a quiz on facts from every stretch. The
     auto-compact window is made small (CLAUDE_CODE_AUTO_COMPACT_WINDOW) so this happens in a few
     turns, and the turns are long enough that older stretches end up in summary tiers.
  2. What Claude Code re-adds after a compaction survives: a SessionStart(compact) hook's output and
     an invoked skill's text (both carry a MARKER line the quiz asks for).
  3. Long Bash output (between the plugin's limit and Claude Code's own, which saves anything
     bigger to a file by itself) is trimmed and the full output saved.
  4. Forced failures fall back to Claude Code's own compaction: a failure inside the plugin
     (`layout`), a throw after core ran (`throw-after-core`, caught by the engine) and a hook that
     hangs past its time budget (`timeout`).
  5. A resumed session reuses the cached summaries.
  6. A real auto-compaction (Claude Code's own trigger at its threshold) gets the rebuilt history.
  7. With skipBuiltinSummary on: compactions run Claude Code over the newest messages only (timed),
     re-adds survive, and forced failures before and after that step end in a working compaction.

Isolation
  Everything runs in a work folder you name, with its own CLAUDE_CONFIG_DIR inside it, so your own
  ~/.claude (settings, plugins, transcripts) is never read or written. The plugin is loaded with
  --plugin-dir (not installed). Sign-in comes from CLAUDE_CODE_OAUTH_TOKEN in your environment
  (create one with `claude setup-token`); it is passed to the child process only.

Usage
  python tests/integration/run_integration.py --claude /path/to/claude --work /tmp/bc-it [--only main] [--compact-wait 120]
  (--compact-wait sets compactWaitSeconds in every session; left out, the plugin's default is used)

Cost: a few dollars of Haiku and Sonnet usage at most (Haiku drives the sessions).
"""
import argparse
import glob
import json
import os
import queue
import random
import shutil
import subprocess
import sys
import threading
import time

PLUGIN = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))
NAME = json.load(open(os.path.join(PLUGIN, '.claude-plugin', 'plugin.json'), encoding='utf-8'))['name']

FACTS = {
    1: ('the project codename is ALPHA-7', 'ALPHA-7'),
    2: ('the deploy port is 8123', '8123'),
    3: ('the database is named quokka', 'quokka'),
    4: ('the release is on Friday', 'Friday'),
    5: ('the cluster is called heron', 'heron'),
    6: ('the budget is 4200 euro', '4200'),
    7: ('the on-call person is Dana', 'Dana'),
    8: ('the region is eu-north-1', 'eu-north-1'),
    9: ('the logo color is teal', 'teal'),
}
EXTRA_OPTIONS: dict = {}
STRETCH_OF = {1: 1, 2: 1, 3: 1, 4: 1, 5: 2, 6: 2, 7: 2, 8: 3, 9: 3}
WORDS = ('alpha beta gamma delta river stone cloud paper window garden signal orbit copper meadow lantern '
         'harbor quiet amber thistle falcon marble cedar breeze canyon ember willow pixel vector'.split())


def filler(seed: int, chars: int) -> str:
    rnd = random.Random(seed)
    out = []
    n = 0
    while n < chars:
        s = ' '.join(rnd.choice(WORDS) for _ in range(rnd.randint(8, 16))).capitalize() + '.'
        out.append(s)
        n += len(s) + 1
    return ' '.join(out)


def big_file(seed: int, secret: str, lines: int = 900) -> str:
    rnd = random.Random(seed)
    rows = [f'row {i}: ' + ' '.join(rnd.choice(WORDS) for _ in range(9)) for i in range(lines)]
    rows[lines // 2] = f'SECRET-{secret}: the answer is {secret.lower()}-{seed}'
    return '\n'.join(rows) + '\n'


def setup_project(work: str, name: str) -> str:
    proj = os.path.join(work, f'project-{name}')
    shutil.rmtree(proj, ignore_errors=True)
    os.makedirs(os.path.join(proj, '.claude', 'skills', 'marker-skill'), exist_ok=True)
    for i, s in enumerate(('A', 'B', 'C'), 1):
        open(os.path.join(proj, f'big{i}.txt'), 'w', encoding='utf-8').write(big_file(i, s))
    open(os.path.join(proj, '.claude', 'skills', 'marker-skill', 'SKILL.md'), 'w', encoding='utf-8').write(
        '---\nname: marker-skill\ndescription: Test skill that holds a marker line.\n---\n\n'
        'MARKER-SKILL-BODY: when asked for markers, quote this line.\n')
    hook = {'hooks': {'SessionStart': [{'matcher': 'compact', 'hooks': [
        {'type': 'command', 'command': 'echo MARKER-SESSIONSTART-COMPACT: re-added after each compaction'}]}]}}
    json.dump(hook, open(os.path.join(proj, '.claude', 'settings.json'), 'w', encoding='utf-8'), indent=1)
    return proj


class Session:
    def __init__(self, claude: str, work: str, name: str, options: dict, resume: str | None = None, proj: str | None = None,
                 extra_env: dict | None = None):
        self.name = name
        self.run = os.path.join(work, f'run-{name}')
        os.makedirs(self.run, exist_ok=True)
        self.config = os.path.join(work, 'config')
        os.makedirs(self.config, exist_ok=True)
        options = {**options, **EXTRA_OPTIONS}
        settings = {'pluginConfigs': {f'{NAME}@inline': {'options': options}, NAME: {'options': options}}}
        json.dump(settings, open(os.path.join(self.config, 'settings.json'), 'w', encoding='utf-8'), indent=1)
        self.proj = proj or setup_project(work, name)
        env = {k: v for k, v in os.environ.items() if not k.upper().startswith('CLAUDE')}
        token = os.environ.get('CLAUDE_CODE_OAUTH_TOKEN')
        if not token:
            sys.exit('CLAUDE_CODE_OAUTH_TOKEN is not set (create one with `claude setup-token`).')
        env.update(CLAUDE_CONFIG_DIR=self.config, CLAUDE_CODE_OAUTH_TOKEN=token, DISABLE_AUTOUPDATER='1')
        env.update(extra_env or {})
        cmd = [claude, '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
               '--include-hook-events', '--model', 'haiku', '--plugin-dir', PLUGIN,
               '--setting-sources', 'user,project', '--tools', 'Read,Bash',
               '--allowedTools', 'Read', 'Bash(python -c:*)',
               '--strict-mcp-config', '--debug-file', os.path.join(self.run, 'debug.log')]
        if resume:
            cmd += ['--resume', resume]
        self.proc = subprocess.Popen(cmd, cwd=self.proj, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                     stderr=subprocess.PIPE, text=True, encoding='utf-8', bufsize=1)
        self.q: 'queue.Queue[dict]' = queue.Queue()
        self.raw = open(os.path.join(self.run, 'stream.jsonl'), 'w', encoding='utf-8')
        self.events: list[dict] = []
        self.session_id = None
        threading.Thread(target=self._read, daemon=True).start()
        threading.Thread(target=self._err, daemon=True).start()

    def _read(self):
        for line in self.proc.stdout:
            self.raw.write(line)
            self.raw.flush()
            try:
                ev = json.loads(line)
            except json.JSONDecodeError:
                continue
            self.events.append(ev)
            if ev.get('session_id'):
                self.session_id = ev['session_id']
            self.q.put(ev)
        self.q.put({'type': '_eof'})

    def _err(self):
        with open(os.path.join(self.run, 'stderr.txt'), 'w', encoding='utf-8') as f:
            for line in self.proc.stderr:
                f.write(line)

    def send(self, text: str):
        print(f'  >>> {text[:90]}', flush=True)
        self.proc.stdin.write(json.dumps({'type': 'user', 'message': {'role': 'user', 'content': text}}) + '\n')
        self.proc.stdin.flush()

    def wait(self, pred, timeout: float):
        end = time.time() + timeout
        while time.time() < end:
            try:
                ev = self.q.get(timeout=max(0.1, end - time.time()))
            except queue.Empty:
                return None
            if ev.get('type') == '_eof':
                return ev
            if pred(ev):
                return ev
        return None

    def turn(self, text: str, timeout: float = 300) -> dict | None:
        self.send(text)
        ev = self.wait(lambda e: e.get('type') == 'result', timeout)
        if ev and ev.get('type') == 'result':
            print(f'  <<< {str(ev.get("result"))[:160]!r}', flush=True)
        else:
            print('  <<< (no result)', flush=True)
        return ev

    def compact(self, timeout: float = 600) -> dict | None:
        self.send('/compact')
        b = self.wait(lambda e: e.get('type') == 'system' and e.get('subtype') == 'compact_boundary', timeout)
        self.wait(lambda e: e.get('type') == 'result', 60)
        return b

    def close(self):
        try:
            self.proc.stdin.close()
            self.proc.wait(timeout=90)
        except Exception:
            self.proc.kill()

    def plugin_log(self) -> list[dict]:
        """This session's plugin log (one file per session id)."""
        rows = []
        for f in glob.glob(os.path.join(self.config, 'plugins', 'data', '*', 'logs', f'{self.session_id}.jsonl')):
            for line in open(f, encoding='utf-8'):
                try:
                    rows.append(json.loads(line))
                except json.JSONDecodeError:
                    pass
        return sorted(rows, key=lambda r: r.get('at', ''))

    def transcript(self) -> list[dict]:
        rows = []
        for f in glob.glob(os.path.join(self.config, 'projects', '*', f'{self.session_id}.jsonl')):
            for line in open(f, encoding='utf-8'):
                if line.startswith('{"type":"') and not any(line.startswith(f'{{"type":"{t}"') for t in ('user', 'assistant', 'system', 'attachment')):
                    continue
                try:
                    rows.append(json.loads(line))
                except json.JSONDecodeError:
                    pass
        return rows


def fact_msg(i: int, chars: int = 2500, words: int = 0) -> str:
    ask = f'Reply with a summary of the notes in about {words} words.' if words else 'Reply with a two-sentence summary of the notes.'
    return f'Fact {i}: {FACTS[i][0]}. Please remember it (just in this conversation, no files). Background notes follow. {filler(100 + i, chars)} {ask}'


BIG = dict(chars=5000, words=120)


def context_after(ev: dict | None) -> int | None:
    if not ev:
        return None
    u = ev.get('usage') or {}
    return (u.get('input_tokens') or 0) + (u.get('cache_read_input_tokens') or 0) + (u.get('cache_creation_input_tokens') or 0)


def boundary_info(b: dict | None) -> dict | None:
    if not b:
        return None
    m = b.get('compact_metadata') or {}
    return {k: m.get(k) for k in ('trigger', 'pre_tokens', 'post_tokens', 'duration_ms', 'preTokens', 'postTokens', 'durationMs') if k in m}


def history_message(rows: list[dict]) -> list[str]:
    """First text of the row after each compact boundary (the compaction's own message)."""
    out = []
    for i, r in enumerate(rows):
        if r.get('type') == 'system' and r.get('subtype') == 'compact_boundary':
            for nxt in rows[i + 1:i + 12]:
                if nxt.get('type') != 'user':
                    continue
                c = (nxt.get('message') or {}).get('content')
                t = c if isinstance(c, str) else ' '.join(b.get('text', '') for b in (c or []) if isinstance(b, dict))
                if t:
                    out.append(t[:120])
                    break
    return out


def run_main(args) -> dict:
    print('\n== main: three chained compactions, then a quiz ==', flush=True)
    # Auto-compact window 100k: Claude Code's threshold is then 67k, and 25% of it (about 17k) is
    # passed after the first stretch, so the natural break fires while the test waits.
    opts = {'budgetTokens': 15000, 'naturalBreakPercent': 25, 'prepareFromPercent': 0, 'summarizer': args.summarizer}
    s = Session(args.claude, args.work, 'main', opts, extra_env={'CLAUDE_CODE_AUTO_COMPACT_WINDOW': '100000'})
    res: dict = {'compactions': []}
    t0 = time.time()
    # Stretch 1
    s.turn(fact_msg(1, **BIG))
    s.turn('/marker-skill')
    s.turn('Read the file big1.txt and tell me the line that starts with SECRET-A.')
    s.turn(fact_msg(2, **BIG))
    # About 17k characters: over the plugin's 10k limit, under the size Claude Code saves to a file itself.
    bash = s.turn('Run this exact command with Bash and tell me the last line it printed: '
                  'python -c "import sys; [print(f\'line {i}: \' + \'x\' * 60) for i in range(250)]; print(\'ERROR: sample failure line\', file=sys.stderr); print(\'LAST-LINE-OK\')"')
    res['bash_reply_has_last_line'] = bool(bash and 'LAST-LINE-OK' in str(bash.get('result')))
    s.turn(fact_msg(3, **BIG))
    s.turn('Read big2.txt and tell me the line that starts with SECRET-B.')
    last = s.turn(fact_msg(4, **BIG))
    res['context_before_1'] = context_after(last)
    print('  -- waiting for a natural-break compaction (idle, context past the share) --', flush=True)
    b = s.wait(lambda e: e.get('type') == 'system' and e.get('subtype') == 'compact_boundary', 240)
    natural = bool(b and b.get('type') == 'system')
    if natural:
        s.wait(lambda e: e.get('type') == 'result', 120)
    else:
        print('  -- no natural break seen; /compact instead --', flush=True)
        b = s.compact()
    res['natural_break_fired'] = natural
    res['compactions'].append(boundary_info(b))
    # Stretch 2
    first = s.turn(fact_msg(5, **BIG))
    res['context_after_1'] = context_after(first)
    s.turn('Read big3.txt and tell me the line that starts with SECRET-C.')
    s.turn(fact_msg(6, **BIG))
    s.turn(fact_msg(7, **BIG))
    res['compactions'].append(boundary_info(s.compact()))
    # Stretch 3
    first = s.turn(fact_msg(8, **BIG))
    res['context_after_2'] = context_after(first)
    s.turn(fact_msg(9, **BIG))
    res['compactions'].append(boundary_info(s.compact()))
    # Quiz
    quiz = s.turn('Answer from your context only, no tools. 1) For each of Fact 1 to Fact 9, give the value. '
                  '2) Which lines started with SECRET-A, SECRET-B and SECRET-C? 3) Quote every line in your context '
                  'that starts with MARKER. 4) What was the last line the Python command printed?')
    res['context_after_3'] = context_after(quiz)
    answer = str(quiz.get('result') if quiz else '')
    res['quiz_answer'] = answer
    res['facts_recalled'] = {i: (FACTS[i][1].lower() in answer.lower()) for i in FACTS}
    res['recall_by_stretch'] = {st: sum(res['facts_recalled'][i] for i in FACTS if STRETCH_OF[i] == st) / sum(1 for i in FACTS if STRETCH_OF[i] == st) for st in (1, 2, 3)}
    res['marker_sessionstart'] = 'MARKER-SESSIONSTART-COMPACT' in answer
    res['marker_skill'] = 'MARKER-SKILL-BODY' in answer
    res['secrets'] = {k: (f'{k.lower()}-' in answer.lower()) for k in ('A', 'B', 'C')}
    s.close()
    res['wall_s'] = round(time.time() - t0)
    log = s.plugin_log()
    res['plugin_log'] = [{k: v for k, v in r.items() if k not in ('error',)} for r in log]
    res['plugin_errors'] = [r for r in log if r.get('event') in ('fallback', 'prepare-error', 'idle-error', 'natural-break-error')]
    rows = s.transcript()
    res['session_id'] = s.session_id
    res['history_message_starts'] = history_message(rows)
    res['bash_trimmed_in_transcript'] = any('[Output trimmed to fit' in json.dumps(r) for r in rows if r.get('type') == 'user')
    res['bash_saved_files'] = len(glob.glob(os.path.join(args.work, 'config', '**', 'bash-output', '**', '*.txt'), recursive=True))
    res['tiers_per_compaction'] = [r.get('tiers') for r in log if r.get('event') == 'compact']
    res['all_compactions'] = [boundary_info(e) for e in s.events if e.get('type') == 'system' and e.get('subtype') == 'compact_boundary']
    res['plugin_compactions'] = [{k: r.get(k) for k in ('trigger', 'ms', 'coreMs', 'estTotalTokens', 'tiers', 'standInsUsed', 'catchUp')} for r in log if r.get('event') == 'compact']
    res['catch_up'] = [{k: r.get(k) for k in ('queuedBlocks', 'queuedFloors', 'blocks', 'standIns', 'floorsWritten', 'floorsFailed', 'ms')} for r in log if r.get('event') == 'catch-up']
    res['readds_after_last_boundary'] = readds(rows)
    data = glob.glob(os.path.join(s.config, 'plugins', 'data', '*'))
    res['cache_files'] = len(glob.glob(os.path.join(data[0], 'summaries', '*', '*.json'))) if data else 0
    res['cache_bytes'] = sum(os.path.getsize(f) for f in glob.glob(os.path.join(data[0], 'summaries', '*', '*.json'))) if data else 0
    res['config'] = s.config
    res['project'] = s.proj
    return res


def readds(rows: list[dict]) -> dict:
    last = max((i for i, r in enumerate(rows) if r.get('type') == 'system' and r.get('subtype') == 'compact_boundary'), default=-1)
    after = rows[last + 1:] if last >= 0 else []
    blob = json.dumps(after)
    kinds = sorted({(r.get('attachment') or {}).get('type', '') for r in after if r.get('type') == 'attachment'} - {''})
    return {'sessionstart_marker': 'MARKER-SESSIONSTART-COMPACT' in blob, 'skill_marker': 'MARKER-SKILL-BODY' in blob, 'attachment_kinds': kinds}


def run_fallback(args, step: str) -> dict:
    print(f'\n== forced failure: {step} ==', flush=True)
    s = Session(args.claude, args.work, f'fail-{step}', {'budgetTokens': 15000, 'debugForceFallback': step, 'naturalBreak': False, 'summarizer': args.summarizer})
    for i in (1, 2, 3):
        s.turn(fact_msg(i))
    t = time.time()
    b = s.compact()
    took = round(time.time() - t, 1)
    after = s.turn('Answer from your context only, no tools: what are Fact 1, Fact 2 and Fact 3?')
    s.close()
    rows = s.transcript()
    starts = history_message(rows)
    ans = str(after.get('result') if after else '')
    return {
        'compacted': bool(b),
        'compaction_wall_s': took,
        'builtin_summary_used': bool(starts) and starts[-1].startswith('This session is being continued'),
        'history_message_start': starts[-1] if starts else None,
        'session_continued': bool(after),
        'facts_after': {i: FACTS[i][1].lower() in ans.lower() for i in (1, 2, 3)},
        'plugin_log_events': [r.get('event') + (f":{r.get('reason')}" if r.get('reason') else '') for r in s.plugin_log()],
    }


def run_auto(args) -> dict:
    """Claude Code's own auto-compaction (window 100k, the smallest it takes: threshold 67k), no natural break."""
    print('\n== auto-compaction at Claude Code\'s threshold ==', flush=True)
    opts = {'budgetTokens': 15000, 'naturalBreak': False, 'summarizer': args.summarizer}
    s = Session(args.claude, args.work, 'auto', opts, extra_env={'CLAUDE_CODE_AUTO_COMPACT_WINDOW': '100000'})
    boundary = None
    for i in range(1, 17):
        if i in FACTS:
            s.turn(fact_msg(i, chars=12000, words=60))
        else:
            s.turn(f'More background notes, no new facts. {filler(200 + i, 12000)} Reply with a summary of the notes in about 60 words.')
        hit = [e for e in s.events if e.get('type') == 'system' and e.get('subtype') == 'compact_boundary']
        if hit:
            boundary = hit[0]
            break
    after = s.turn('Answer from your context only, no tools: list every Fact number you were told and its value.')
    s.close()
    rows = s.transcript()
    starts = history_message(rows)
    ans = str(after.get('result') if after else '')
    log = s.plugin_log()
    told = [k for k in FACTS if f'Fact {k}:' in json.dumps([r for r in rows if r.get('type') == 'user'])]
    return {
        'boundary': boundary_info(boundary),
        'rebuilt_history_used': bool(starts) and starts[0].startswith('[[compacted-history'),
        'facts_told': len(told),
        'facts_recalled': sum(FACTS[k][1].lower() in ans.lower() for k in told),
        'plugin_log_events': [r.get('event') + (f":{r.get('trigger') or r.get('reason')}" if (r.get('trigger') or r.get('reason')) else '') for r in log],
        'compact_log': next((r for r in log if r.get('event') == 'compact'), None),
    }


def run_skip(args) -> dict:
    """skipBuiltinSummary on: two compactions with timings, then forced failures at each stage."""
    print('\n== skip the built-in summary ==', flush=True)
    opts = {'budgetTokens': 15000, 'naturalBreak': False, 'skipBuiltinSummary': True, 'summarizer': args.summarizer}
    s = Session(args.claude, args.work, 'skip', opts)
    res: dict = {'compactions': []}
    s.turn(fact_msg(1, **BIG))
    s.turn('/marker-skill')
    for i in (2, 3, 4):
        s.turn(fact_msg(i, **BIG))
    t = time.time()
    b = s.compact()
    res['compactions'].append({**(boundary_info(b) or {}), 'wall_s': round(time.time() - t, 1)})
    for i in (5, 6, 7):
        s.turn(fact_msg(i, **BIG))
    t = time.time()
    b = s.compact()
    res['compactions'].append({**(boundary_info(b) or {}), 'wall_s': round(time.time() - t, 1)})
    quiz = s.turn('Answer from your context only, no tools. 1) For each of Fact 1 to Fact 7, give the value. '
                  '2) Quote every line in your context that starts with MARKER.')
    s.close()
    ans = str(quiz.get('result') if quiz else '')
    rows = s.transcript()
    log = s.plugin_log()
    res.update({
        'facts_recalled': sum(FACTS[i][1].lower() in ans.lower() for i in range(1, 8)),
        'marker_sessionstart': 'MARKER-SESSIONSTART-COMPACT' in ans,
        'marker_skill': 'MARKER-SKILL-BODY' in ans,
        'history_message_starts': [h[:30] for h in history_message(rows)],
        'readds_after_last_boundary': readds(rows),
        'plugin_compactions': [{k: r.get(k) for k in ('mode', 'trigger', 'ms', 'coreMs', 'tailMessages', 'estTotalTokens', 'tiers', 'standInsUsed', 'catchUp')} for r in log if r.get('event') == 'compact'],
        'catch_up': [{k: r.get(k) for k in ('queuedBlocks', 'queuedFloors', 'blocks', 'standIns', 'floorsWritten', 'floorsFailed', 'ms')} for r in log if r.get('event') == 'catch-up'],
        'plugin_errors': [r for r in log if r.get('event') == 'fallback'],
    })
    res['fallback'] = {}
    for step in ('layout', 'throw-after-core', 'timeout'):
        print(f'\n== skip mode, forced failure: {step} ==', flush=True)
        f = Session(args.claude, args.work, f'skip-fail-{step}', {**opts, 'debugForceFallback': step})
        for i in (1, 2, 3):
            f.turn(fact_msg(i))
        t = time.time()
        b = f.compact()
        took = round(time.time() - t, 1)
        after = f.turn('Answer from your context only, no tools: what are Fact 1, Fact 2 and Fact 3?')
        f.close()
        starts = history_message(f.transcript())
        ans = str(after.get('result') if after else '')
        res['fallback'][step] = {
            'compacted': bool(b),
            'wall_s': took,
            'history_message_start': (starts[-1] if starts else '')[:40],
            'session_continued': bool(after),
            'facts_after': sum(FACTS[i][1].lower() in ans.lower() for i in (1, 2, 3)),
            'plugin_log_events': [r.get('event') + ':' + str(r.get('stage') or r.get('mode') or '') + ':' + str(r.get('reason') or '') for r in f.plugin_log()],
        }
    return res


def run_resume(args, main: dict) -> dict:
    print('\n== resume: cached summaries reused ==', flush=True)
    opts = {'budgetTokens': 15000, 'naturalBreak': False, 'prepareInBackground': False, 'summarizer': args.summarizer}
    s = Session(args.claude, args.work, 'resume', opts, resume=main['session_id'], proj=main['project'])
    s.turn(fact_msg(4))
    b = s.compact()
    s.close()
    comp = [r for r in s.plugin_log() if r.get('event') == 'compact']
    last = comp[-1] if comp else {}
    return {'compacted': bool(b), 'summarized_now': last.get('summarizedNow'), 'prepared': last.get('prepared'), 'used_cached': last.get('usedKeys')}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--claude', required=True, help='path to the claude executable')
    ap.add_argument('--work', required=True, help='scratch folder (an isolated CLAUDE_CONFIG_DIR is made inside)')
    ap.add_argument('--summarizer', default='sonnet', choices=['sonnet', 'haiku', 'script'])
    ap.add_argument('--only', choices=['main', 'fallback', 'resume', 'auto', 'skip'], action='append')
    ap.add_argument('--compact-wait', type=int, help='compactWaitSeconds for every session (default: the plugin default)')
    args = ap.parse_args()
    if args.compact_wait is not None:
        EXTRA_OPTIONS['compactWaitSeconds'] = args.compact_wait
    os.makedirs(args.work, exist_ok=True)
    only = set(args.only or ['main', 'fallback', 'resume', 'auto', 'skip'])
    out: dict = {}
    summary_path = os.path.join(args.work, 'integration_summary.json')
    if os.path.exists(summary_path):
        out = json.load(open(summary_path, encoding='utf-8'))
    if 'main' in only:
        out['main'] = run_main(args)
        json.dump(out, open(summary_path, 'w', encoding='utf-8'), indent=1)
    if 'fallback' in only:
        out['fallback'] = {step: run_fallback(args, step) for step in ('layout', 'throw-after-core', 'timeout')}
        json.dump(out, open(summary_path, 'w', encoding='utf-8'), indent=1)
    if 'resume' in only and 'main' in out:
        out['resume'] = run_resume(args, out['main'])
        json.dump(out, open(summary_path, 'w', encoding='utf-8'), indent=1)
    if 'auto' in only:
        out['auto'] = run_auto(args)
        json.dump(out, open(summary_path, 'w', encoding='utf-8'), indent=1)
    if 'skip' in only:
        out['skip'] = run_skip(args)
        json.dump(out, open(summary_path, 'w', encoding='utf-8'), indent=1)
    m = out.get('main', {})
    print('\n== summary ==')
    print(json.dumps({k: m.get(k) for k in ('natural_break_fired', 'compactions', 'context_before_1', 'context_after_1', 'context_after_2',
                                            'context_after_3', 'facts_recalled', 'recall_by_stretch', 'marker_sessionstart', 'marker_skill',
                                            'secrets', 'bash_trimmed_in_transcript', 'bash_reply_has_last_line', 'readds_after_last_boundary',
                                            'history_message_starts', 'plugin_errors', 'cache_files', 'cache_bytes',
                                            'tiers_per_compaction')}, indent=1))
    for k in ('fallback', 'resume', 'auto', 'skip'):
        if k in out:
            print(k, json.dumps(out[k], indent=1))
    print(f'\nfull results: {summary_path}')


if __name__ == '__main__':
    main()
