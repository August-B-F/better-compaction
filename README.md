# better-compaction

better-compaction is a Claude Code plugin that changes what Claude keeps when it auto-compacts. Your recent chat stays word for word, older stuff gets squeezed more the older it is, so Claude doesn't forget everything every compaction.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/recall-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/recall-light.svg">
  <img alt="Share of quiz questions answered right after a compaction. Built-in compaction 50%, better-compaction 77%, no compaction (full history) 94%" src="docs/recall-light.svg">
</picture>

That's 576 quiz questions about 12 compactions from my own sessions. A model answered each one from only what was left in the context after the compaction, and Sonnet graded the answers. 9 of the 12 come from one long session, so it's one person's sessions, not a general result.

## What it keeps

When Claude Code compacts, better-compaction rebuilds the history from the whole session transcript and puts it in place of the built-in summary.

- The session is cut into blocks, one per message you typed. Huge ones get split, tiny ones merged.
- The newest blocks stay word for word, your messages and Claude's replies. Tool calls become one line, tool output a short stub with its size and first and last lines.
- Older blocks get shorter summaries the older they are, the oldest just one line each. Your own messages stay word for word in all of them, up to 2,000 characters each.
- All of it fits in 45k tokens, together with the newest messages Claude Code keeps itself.
- It's rebuilt from the full transcript every time, so the third compaction isn't a summary of a summary of a summary.
- Claude is told where the full transcript file is, so it can look up exact details that got cut.

Older parts still lose detail, that's the trade. And since your messages stay word for word, pasting huge things eats the budget and the oldest blocks drop out sooner.

The summaries are written by Sonnet in the background while you work and cached on disk, so each block is only summarized once, also when you resume a session.

It also compacts at a natural break. When the session goes idle past 90% of the auto-compact point, it compacts right then instead of in the middle of a task.

Whatever Claude Code adds back after a compaction (skills, file references, SessionStart hook output) is kept. If something fails, times out or comes out too big, you get Claude Code's own result and the reason goes to a log file. It only uses Claude Code's own plugin and hook system, no proxy, no reusing your login somewhere else, no patching Claude Code.

There's a Bash trimmer too, on by default. Bash output between 10k and about 30k characters gets cut to the start, the lines that look like errors and the end, and the full output is saved to a file whose path is in the output. Claude Code already saves anything over about 30k to a file by itself.

## What Claude remembers

The biggest gains are decisions and things that already failed, which the built-in summary mostly loses.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/by-type-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/by-type-light.svg">
  <img alt="Recall by kind of question, built-in vs better-compaction. Facts 52 vs 79, your rules 65 vs 72, decisions 30 vs 79, failed attempts 39 vs 73, open tasks 58 vs 80, current step 71 vs 83" src="docs/by-type-light.svg">
</picture>

Old stuff is where it really shows. For things from two compactions back the built-in one gets 10% right, better-compaction 49%.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/by-age-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/by-age-light.svg">
  <img alt="Recall by how old the info is, built-in vs better-compaction. Oldest third of the stretch 40 vs 76, middle third 60 vs 84, newest third 69 vs 84, one compaction earlier 12 vs 58, two compactions earlier 10 vs 49" src="docs/by-age-light.svg">
</picture>

A judge also rated how well Claude carried on with the task right after a compaction, 0 to 10. That came out even, 6.6 for both, so what you get is memory, not better work right away.

## Size, time and cost

The built-in compaction leaves a different amount every time. In my last 99 it was 26k tokens in the middle (median), mostly 20k to 31k, anywhere from 9k to 103k. better-compaction fills up to 45k, so about 19k more than a typical built-in one.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/size-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/size-light.svg">
  <img alt="Histogram of what 99 built-in compactions left, median 26k tokens, most between 15k and 40k, one over 100k. better-compaction is marked at up to 45k" src="docs/size-light.svg">
</picture>

By default compaction isn't faster. It still waits for Claude Code's own summary as the fallback, and in my sessions that took 114 s in the middle, 51 s to 297 s (0 s the few times Claude Code had it ready early). better-compaction adds 2 to 5 ms on top when the summaries were already written in the background. When they weren't, the missing ones get written while Claude Code's summary runs, in one test run that added 6.5 s.

With `skipBuiltinSummary` on, Claude Code only writes a throwaway one-liner over the newest messages. That step can't go, it's what builds the stuff Claude Code adds back after a compaction. Compaction then took 2.8 s in my test sessions, 8 s when two summaries still had to be written. If better-compaction fails with it on, the full built-in compaction runs instead, so that one is as slow as before. It's off by default since the safe way is to have the full built-in summary ready before anything gets swapped.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/time-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/time-light.svg">
  <img alt="Seconds per compaction. Built-in median 114 s, middle half 90 to 156 s, range 51 to 297 s. better-compaction by default the same. better-compaction with skip on 2.8 s, at most 8 s, in test sessions" src="docs/time-light.svg">
</picture>

It costs more. My sessions hit the auto-compact point at 367k tokens, and one stretch of work between two compactions costs about $10.85 at Opus 5.5 list prices. By default better-compaction adds about 11% to that. Most of it is the Sonnet summaries (about $0.77) and the bigger context getting read from cache on every call, and you compact about 7% more often since there's less room left after each one. Claude Code's own summary still costs about $0.28 per compaction like now. With `skipBuiltinSummary` on that's an estimated $0.05 and the total goes down to about 9%. On a Pro or Max plan it's plan usage instead of dollars, same proportions.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/cost-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/cost-light.svg">
  <img alt="Extra usage per stretch of work compared with built-in compaction. Default with Sonnet summaries +$1.21 (+11%), recall 77.5%. Default with the built-in summary skipped +$0.96 (+9%). Haiku summaries +$0.53 (+5%), recall 75.3%. Script summaries +$0.44 (+4%), recall 71.6%" src="docs/cost-light.svg">
</picture>

The assumptions are in [docs/data/cost_assumptions.csv](docs/data/cost_assumptions.csv), and `python docs/make_charts.py` redoes the math and the charts.

A few more numbers from my test runs. Hooks on each tool call take 1 to 5 ms. The plugin reads the session transcript once in the background, about 3 s per 50 MB, then only the new lines. Cached summaries take about 1.2 KB per block, around 1 MB for my biggest session.

## Install

```
/plugin install better-compaction --marketplace August-B-F/better-compaction
```

or from a shell

```
claude plugin install better-compaction --marketplace August-B-F/better-compaction
```

In the desktop app click + next to the prompt box, then Plugins, Add marketplace with `August-B-F/better-compaction`, then Add plugin. The VS Code extension uses the same Claude config folder, so installing it once from a terminal covers that too.

For headless runs (`claude -p`, Docker workers) run the shell command in the image, or point at a checkout with `claude -p --plugin-dir /path/to/better-compaction ...`. The natural break works headless too.

I've tested it on Claude Code 2.1.348, in headless `claude -p` runs and the plugin test kit on Windows. I haven't tried it inside the VS Code extension, the desktop app or Linux in Docker yet. The parts that only run there are the direct compaction call at a natural break (headless goes through `/compact`), the toasts and the settings screen.

## Settings

You get a settings screen when you install it, and each setting is a row in the `/plugin` config menu after that.

| Setting | Default | What it does |
| --- | --- | --- |
| `enabled` | on | Off means plain built-in compaction. |
| `budgetTokens` | 45000 | Size of the rebuilt history plus the newest messages Claude Code keeps. |
| `summarizer` | sonnet | `sonnet` (default), `haiku` is about 10x cheaper and a bit worse, `script` uses no model and forgets more of the old stuff. |
| `skipBuiltinSummary` | off | Skip Claude Code's own full summary so compaction takes seconds. The full built-in compaction then only runs if better-compaction fails. |
| `charsPerToken` | 2.4 | Used to estimate sizes. |
| `naturalBreak` | on | Compact when idle and past the share below. |
| `naturalBreakPercent` | 90 | Share of the auto-compact point for the natural break. |
| `prepareInBackground` | on | Write summaries in the background. |
| `prepareFromPercent` | 50 | Start writing them once the context is past this share of the auto-compact point. |
| `compactWaitSeconds` | 120 | How long a compaction waits for missing summaries before using plain stand-ins. |
| `bashTrim` | on | Trim long Bash output and save the full output. |
| `bashTrimChars` | 10000 | Trim Bash output longer than this many characters. |
| `cacheDir` | (empty) | Where summaries, logs and saved output go. Empty means the plugin's data folder in your Claude config folder. |
| `retentionDays` | 30 | Cached files not used for this long get deleted. |
| `debugForceFallback` | off | Test switch that makes a compaction fail on purpose. Leave it off. |

## Privacy

- The summaries are your conversation, summarized. They stay on your machine in the cache folder and get deleted after 30 days unused.
- The log has counts, timings and error reasons, never conversation text.
- Saved Bash output goes to the session's scratchpad folder, or the plugin's data folder, with the same 30 days.
- No telemetry. The only network calls are Claude Code's own model calls for the summaries, on your own account.

## Uninstall

```
/plugin uninstall better-compaction
```

The cache stays in the plugin's data folder under your Claude config folder (`plugins/data/`) until you delete it.

## Tests

`claude plugin test .` runs the unit tests (block splitting, tiers, budget fitting, stubs, the fallbacks, the skip setting). `tests/integration/run_integration.py` runs real headless sessions in a throwaway config folder, with chained compactions (Claude Code's own auto-compact point, a natural break and `/compact`), forced failures that have to end in the built-in result, a resumed session, the Bash trimmer and the skip setting. It needs `CLAUDE_CODE_OAUTH_TOKEN` (from `claude setup-token`) and costs a few dollars at most.

## License

MIT
