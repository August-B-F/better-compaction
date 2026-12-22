# better-compaction

A Claude Code plugin that changes what Claude keeps when it compacts. Recent chat stays word for word and older stuff gets squeezed harder the older it is, so Claude stops forgetting everything every time it compacts.

I hate the built-in compaction, Claude basically turns into a new agent after it. This fixes that part and leaves the rest alone. It only uses Claude Code's own plugin and hook system, no proxy and no messing with your login, so it's within the rules.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/recall-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/recall-light.svg">
  <img alt="Share of quiz questions answered right after a compaction. Built-in compaction 51%, better-compaction 79%, no compaction (full history) 93%" src="docs/recall-light.svg">
</picture>

## how it works

When Claude Code compacts, the plugin rebuilds the history from the full transcript and swaps it in instead of the summary. There's one block per message you sent. New blocks stay as they were (no thinking, tool output cut to a short stub) and old ones get summarized by Sonnet in the background, shorter the older they are. Your own messages are always kept whole, only big pasted text gets shortened. Every part has its dates on it. It all fits in 45k tokens and gets rebuilt from scratch every time, so the 3rd compaction isn't a summary of a summary. In really long sessions the oldest blocks stop fitting, so every older part between two compactions keeps one line about what happened in it.

At the end there's a short where-things-stand part. It lists what's still running in the background, what's scheduled, which files the session changed that aren't committed yet and what Claude last asked you. That part comes straight from the transcript and `git status`, no model, so it doesn't guess. On 36 real points from my sessions the questions about what was still running went from 68% right to 90%.

It also compacts when you're idle and close to the limit instead of in the middle of something. If anything breaks you just get the normal compaction. Huge Bash output gets trimmed too and the full thing saved to a file, you can turn that off.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/by-type-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/by-type-light.svg">
  <img alt="Recall by kind of question, built-in vs better-compaction. Facts 53 vs 80, your rules 67 vs 81, decisions 29 vs 78, failed attempts 41 vs 70, open tasks 55 vs 79, current step 72 vs 87" src="docs/by-type-light.svg">
</picture>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/by-age-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/by-age-light.svg">
  <img alt="Recall by how old the info is, built-in vs better-compaction. Oldest third of the stretch 41 vs 78, middle third 56 vs 83, newest third 70 vs 84, one compaction earlier 13 vs 66, two compactions earlier 10 vs 47" src="docs/by-age-light.svg">
</picture>

## cost and speed

It costs about 9% more usage. Most of that is the Sonnet summaries and having more left in the context after a compaction, about 19k more than the built-in one leaves for me (that varies a lot).

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/size-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/size-light.svg">
  <img alt="Histogram of what 99 built-in compactions left, median 26k tokens, most between 15k and 40k, one over 100k. better-compaction is marked at up to 45k" src="docs/size-light.svg">
</picture>

Compaction usually takes 2 to 4 s for me, the built-in one around 2 min. If one summary isn't written yet it doesn't wait for it, it puts in a quick script version and Sonnet writes the real one right after. Not waiting for one didn't change the quiz score, not waiting for seven did, so if more is missing it waits like before. That happens when you compact early, before the background summaries got going, or in an old session you just resumed. For me those took 34 s and 2 min. It stops waiting after 2 min (`compactWaitSeconds`) and uses short stand-ins for what isn't done. If the plugin fails the full built-in one runs after it, so that one is slow. Turn `skipBuiltinSummary` off if you want Claude Code's full summary ready first every time, then it's as slow as before.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/time-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/time-light.svg">
  <img alt="Seconds per compaction. Built-in median 114 s, middle half 90 to 156 s, range 51 to 297 s. better-compaction median 4 s, middle half 4 to 34 s, range 2 to 125 s, 5 real compactions, the 2 slow ones had a lot missing. better-compaction with skipBuiltinSummary off the same as built-in" src="docs/time-light.svg">
</picture>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/cost-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/cost-light.svg">
  <img alt="Extra usage per stretch of work compared with built-in compaction. Default with Sonnet summaries +$0.96 (+9%), recall 77.5%. Sonnet with the full built-in summary kept +$1.21 (+11%). Haiku summaries +$0.28 (+3%), recall 75.3%. Script summaries +$0.19 (+2%), recall 71.6%" src="docs/cost-light.svg">
</picture>

The numbers behind the charts are in [docs/data](docs/data) and `python docs/make_charts.py` redoes them.

## install

```
/plugin install better-compaction --marketplace August-B-F/better-compaction
```

The VS Code extension uses the same config so that covers it too. For `claude -p` or Docker run `claude plugin install better-compaction --marketplace August-B-F/better-compaction` in the image, or use `--plugin-dir`.

I use it daily in VS Code on Windows, and it runs headless in Docker on Linux too. Tested on Claude Code 2.1.355. Haven't tried the desktop app yet.

## settings

| setting | default | |
| --- | --- | --- |
| `enabled` | on | off = normal compaction |
| `budgetTokens` | 45000 | how much it keeps after a compaction |
| `summarizer` | sonnet | `sonnet`, `haiku` (10x cheaper, bit worse) or `script` (no model, forgets more old stuff) |
| `skipBuiltinSummary` | on | skip Claude Code's own full summary so compaction takes seconds, off = wait for it every time |
| `naturalBreak` | on | compact when idle and near the limit |
| `naturalBreakPercent` | 90 | how near |
| `naturalBreakCommand` | on | where Claude Code won't let a plugin compact by itself (the VS Code extension, `-p`) it sends `/compact`, which shows as a prompt row, off = wait for Claude Code's own auto-compaction there |
| `prepareInBackground` | on | write summaries in the background |
| `prepareFromPercent` | 50 | start writing them at this % of the limit |
| `compactWaitSeconds` | 120 | max wait for missing summaries, 0 = never wait |
| `quickCompactMax` | 1 | up to this many missing summaries it doesn't wait for, 0 = always wait |
| `stateBlock` | on | the where-things-stand part at the end |
| `stateGit` | on | its git part, `git status` in the repos the session edited |
| `bashTrim` | on | trim long Bash output, full output goes to a file |
| `bashTrimChars` | 10000 | trim above this many characters |
| `charsPerToken` | 2.4 | for size estimates |
| `cacheDir` | empty | where summaries and logs go, empty = the plugin's data folder |
| `retentionDays` | 30 | delete cached stuff not used for this long |
| `recall` | on | gives Claude a tool to search all your old chats |
| `debugForceFallback` | off | makes compaction fail on purpose, for testing |

There's also a recall tool. Claude can search every earlier chat on your machine by words or dates and read around a hit, so stuff from a month ago is a search away instead of gone. It builds its own small index in the background and only reads Claude Code's transcripts, never changes them.

## what it reads, writes and sends

It reads your Claude Code transcripts, the current one for compaction and all of them for the recall index. It never changes them. For the where-things-stand part it runs `git status` in the repos the session edited files in. That's read only, turn it off with `stateGit`.

It writes summaries, the recall index, its logs and full copies of trimmed Bash output to its data folder, `plugins/data/` in your Claude config folder unless you set `cacheDir`. Stuff not used for `retentionDays` gets deleted.

To write summaries it sends chunks of your chat to Sonnet, or Haiku if you pick that, through Claude Code's own model calls on your account. Nothing goes anywhere else. No telemetry, no servers of its own.

It changes what Claude sees in two spots, the history after a compaction and long Bash output when `bashTrim` is on. It doesn't touch your settings or permissions.

## uninstall

```
/plugin uninstall better-compaction
```

The cache is in `plugins/data/` in your Claude config folder if you want that gone too.

Run the tests with `claude plugin test .`

MIT
