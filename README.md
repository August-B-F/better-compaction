# better-compaction

I hate Claude Code's built-in compaction. Every time it runs, Claude feels like a new agent that skimmed a short note about what we were doing. So I tested a bunch of ways to fix it on my own sessions, and this plugin is the one that won.

It changes one thing: what's left in the context after a compaction. The goal is that Claude doesn't get worse after compaction, without overdoing it. It stays inside the rules and only uses Claude Code's own plugin and hook system. No proxy, no reusing your login token somewhere else, no patching Claude Code.

## What it does

When Claude Code compacts, it still writes its own summary first. That's the fallback. Then the plugin rebuilds the history from the whole session transcript and swaps it in:

- The session is cut into blocks, one per message you typed (a huge one is split, tiny ones are merged).
- The newest blocks stay as a cleaned log: your messages and Claude's replies word for word, tool calls on one line, tool output as a short stub (size, first and last lines).
- Older blocks get shorter and shorter summaries: light, heavy, then one line. Your own messages stay word for word in every tier (capped at 2,000 characters each).
- All of it fits in 45k tokens, including the newest messages Claude Code keeps.
- It's rebuilt from the full transcript every time, so the third compaction isn't a summary of a summary of a summary.
- Claude is told where the full transcript is, so it can look up exact details that were cut.

The summaries are written by Sonnet in the background while you work and cached on disk, so a block is only summarized once, also across resumed sessions.

It also compacts at a natural break: when the session goes idle and the context is past 90% of the auto-compact point, it compacts right then instead of in the middle of a task.

Whatever Claude Code re-adds after a compaction (skills, file references, SessionStart hook output) is kept. If anything fails, times out or comes out too big, you get Claude Code's own result untouched, and the reason goes to a log file.

There's also an optional Bash trimmer (on by default): Bash output between 10k and about 30k characters is cut down to the start, the error-looking lines and the end, and the full output is saved to a file whose path is in the output. Claude Code already saves anything bigger than about 30k to a file on its own.

## Benchmark

I took 12 compaction points from my own sessions: 6 single compactions and 2 chains of 3 compactions in a row. For each one a model wrote quiz questions about what happened before the compaction (facts, rules I'd set, decisions, things that failed, open tasks, where things stood), 576 questions in all. Then I built what each method leaves in the context, had a model answer the quiz from only that, and had Sonnet grade the answers. 9 of the 12 points come from one long session of mine, so this is one person's sessions, not a general result.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/recall-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/recall-light.svg">
  <img alt="Recall after one compaction: built-in 50%, better-compaction 77%, cleaned full log 79%, no compaction 94%" src="docs/recall-light.svg">
</picture>

The gap gets bigger with every compaction. These are the questions about the first stretch of a session, asked again after compaction 1, 2 and 3:

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/chain-recall-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/chain-recall-light.svg">
  <img alt="First-stretch recall after compactions 1, 2 and 3: built-in 48, 18, 10 percent; better-compaction 84, 59, 49 percent; no compaction 98, 96, 93 percent" src="docs/chain-recall-light.svg">
</picture>

The cleaned full log (everything word for word, tool output as stubs, no summaries) remembers about as well, but it grows with every compaction, so it doesn't fix anything long term. better-compaction stays flat:

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/context-size-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/context-size-light.svg">
  <img alt="Context size after compactions 1, 2 and 3: built-in about 10k tokens, better-compaction about 47k, cleaned full log 51k, 115k, 157k" src="docs/context-size-light.svg">
</picture>

I also had a judge rate how well Claude carried on with the task right after a compaction (0 to 10). That came out even, 6.6 for both. So what you get is memory, not a jump in work quality.

In a smaller follow-up run (40 questions, one compaction point) the three summary writers scored: Sonnet 86%, Haiku 85%, script 81%. That's too small to call, so Sonnet stays the default for now.

## Cost

Size first. The built-in result depends a lot on the session: in my last 98 compactions it was about 26k tokens (median), usually 20k to 32k, but anywhere from 9k to 103k. better-compaction is up to 45k, so about 19k more than a typical built-in one.

My sessions hit the auto-compact point at 367k tokens. Per stretch of work between two built-in compactions, at Opus 5.5 list prices, that's about $10.85. better-compaction adds:

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/cost-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/cost-light.svg">
  <img alt="Extra usage per stretch of work: Sonnet summaries +$1.35 (+12%), Haiku summaries +$0.62 (+6%), script summaries +$0.58 (+5%)" src="docs/cost-light.svg">
</picture>

Where it comes from:

1. The compaction itself. It still lets Claude Code write its own summary (so there's something safe to fall back to) and throws it away when the rebuild works. That's about $0.28 per compaction, same as now. Skipping it would be cheaper and faster, but then a failure would leave nothing to fall back to, so for now I pay it.
2. The summaries: about 266k Sonnet tokens per stretch, $0.77. With Haiku about $0.04, in script mode nothing.
3. The bigger context: in those sessions the built-in result was about 20k, so the context is about 25k bigger on every call until the next compaction. Those are cache reads ($0.20 per million), about $0.32 over a stretch, plus $0.24 to write the bigger start into the cache.
4. The next compaction comes sooner: 278k tokens of room instead of 303k, so about 9% more compactions. That's already in the numbers above.

On a Pro or Max plan it's plan usage instead of dollars, same proportions. For me it's worth it: about 12% more usage to go from 50% to 77% recall after a compaction, and from 10% to 49% for stuff from three compactions back. The assumptions are in [docs/data/cost_assumptions.csv](docs/data/cost_assumptions.csv), and `python docs/make_charts.py` redoes the math and the charts.

## Speed

Compaction isn't faster. It still waits for Claude Code's own summary, which took 118 s in my sessions (median; usually 90 to 156 s, worst 297 s), or 0 s when Claude Code had already precomputed it. better-compaction's own step on top of that took 2 to 5 ms in my test runs when the summaries were already written in the background. Missing ones get written while Claude Code's summary runs. In one run where nothing had been prepared (back-to-back turns, never idle) that added 6.5 s. It waits at most 120 s for them before using plain stand-ins. The natural break helps here: the wait happens while you're idle, not mid-task.

Other numbers from my test runs:

- Background summaries: Sonnet, about 4k tokens in and 500 out per block, 3 calls at a time, a few seconds each.
- Hooks on each tool call: 1 to 5 ms. Trimming 1.6 MB of Bash output: 3 ms.
- Startup: it reads the session transcript once in the background, about 3 s per 50 MB (so roughly 20 s for my biggest transcript, 500 MB), then only new lines.
- Disk: about 1.2 KB of cached summaries per block, so around 1 MB for my biggest session.

## Install

```
/plugin install better-compaction --marketplace August-B-F/better-compaction
```

From a shell:

```
claude plugin install better-compaction --marketplace August-B-F/better-compaction
```

In the desktop app: click + next to the prompt box, then Plugins, Add marketplace with `August-B-F/better-compaction`, then Add plugin. The VS Code extension uses the same Claude config folder, so installing it once from a terminal covers it too.

For headless runs (`claude -p`, Docker workers), run the shell command in the image, or point at a checkout with `claude -p --plugin-dir /path/to/better-compaction ...`. The natural break works headless too.

I've tested it on Claude Code 2.1.348.

## Settings

You get a settings screen when you install it, and each setting is a row in the `/plugin` config menu after that.

| Setting | Default | What it does |
| --- | --- | --- |
| `enabled` | on | Off means plain built-in compaction. |
| `budgetTokens` | 45000 | Size of the rebuilt history plus the messages Claude Code keeps. The benchmark used 45000. |
| `summarizer` | sonnet | Who writes the summaries: `sonnet`, `haiku` or `script` (no model call: text cut down by rules). |
| `charsPerToken` | 2.4 | Used to estimate sizes. |
| `naturalBreak` | on | Compact when idle and past the share below. |
| `naturalBreakPercent` | 90 | Share of the auto-compact point for the natural break. |
| `prepareInBackground` | on | Write summaries in the background. |
| `prepareFromPercent` | 50 | Start background summaries once the context is past this share of the auto-compact point. |
| `compactWaitSeconds` | 120 | How long a compaction waits for missing summaries. |
| `bashTrim` | on | Trim long Bash output and save the full output. |
| `bashTrimChars` | 10000 | Trim Bash output longer than this (characters). |
| `cacheDir` | (empty) | Where summaries, logs and saved output go. Empty means the plugin's data folder in your Claude config folder. |
| `retentionDays` | 30 | Cached files not used for this long are deleted. |
| `debugForceFallback` | off | Test switch that makes a compaction fail on purpose. Leave it off. |

## Privacy

- The summaries are your conversation, summarized. They stay on your machine in the cache folder and are deleted after 30 days unused.
- The log has counts, timings and error reasons, never conversation text.
- Saved Bash output goes to the session's scratchpad folder, or the plugin's data folder, with the same 30 days.
- No telemetry. The only network calls are Claude Code's own model API, for the summaries, on your own account.

## Downsides

- More usage: about 12% more per stretch of work with Sonnet, about 6% with Haiku or script mode.
- Less room after a compaction: up to 45k instead of about 26k, so you compact about 9% more often.
- Compaction isn't faster, since it still waits for Claude Code's own summary.
- Summaries of your sessions sit on disk for 30 days.
- It only acts when a compaction happens. It can't change history that was already sent, and it can't shrink what's in the context between compactions (except new Bash output).
- Sonnet summaries can miss things. Older parts of the session lose detail, that's the trade.
- Your own messages are kept word for word, so if you paste huge things, they eat the budget and the oldest blocks get dropped sooner.
- On any error it falls back to the built-in compaction (with a toast and a log line), so now and then you just get the old behavior.
- If the plugin hangs, Claude Code stops waiting for it after its hook time limit (about 40 s on my machine) and uses its own summary, so that compaction is slower.
- Not tested yet: inside the VS Code extension and the desktop app (I tested headless `claude -p` runs and the plugin test kit, on Windows), and Linux in Docker. In the extension, the parts that only run there are the direct compaction call at a natural break (headless it goes through `/compact`), the toasts and the settings screen.

## Uninstall

```
/plugin uninstall better-compaction
```

The cache stays in the plugin's data folder under your Claude config folder (`plugins/data/`) until you delete it.

## Tests

```
claude plugin test .
```

runs the unit tests (block splitting, tiers, budget fitting, stubs, the fallbacks). `tests/integration/run_integration.py` runs real headless sessions in a throwaway config folder: four chained compactions (one at Claude Code's own auto-compact point, one at a natural break, two with `/compact`), forced failures that must end in the built-in result, a resumed session and the Bash trimmer. It needs `CLAUDE_CODE_OAUTH_TOKEN` (from `claude setup-token`) and costs a few dollars at most.

## License

MIT
