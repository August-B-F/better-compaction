# better-compaction

A Claude Code plugin that changes what Claude keeps when it compacts. Recent chat stays word for word and older stuff gets squeezed harder the older it is, so Claude stops forgetting everything every time it compacts.

I hate the built-in compaction, Claude basically turns into a new agent after it. This fixes that part and leaves the rest alone. It only uses Claude Code's own plugin and hook system, no proxy and no messing with your login, so it's within the rules.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/recall-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/recall-light.svg">
  <img alt="Share of quiz questions answered right after a compaction. Built-in compaction 50%, better-compaction 77%, no compaction (full history) 94%" src="docs/recall-light.svg">
</picture>

## how it works

When Claude Code compacts, the plugin rebuilds the history from the full transcript and swaps it in instead of the summary. There's one block per message you sent. New blocks stay as they were (no thinking, tool output cut to a short stub) and old ones get summarized by Sonnet in the background, shorter the older they are. Your own messages are always kept. It all fits in 45k tokens and gets rebuilt from scratch every time, so the 3rd compaction isn't a summary of a summary. In really long sessions the oldest blocks stop fitting, so every older part between two compactions keeps one line about what happened in it.

It also compacts when you're idle and close to the limit instead of in the middle of something. If anything breaks you just get the normal compaction. Huge Bash output gets trimmed too and the full thing saved to a file, you can turn that off.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/by-type-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/by-type-light.svg">
  <img alt="Recall by kind of question, built-in vs better-compaction. Facts 52 vs 79, your rules 65 vs 72, decisions 30 vs 79, failed attempts 39 vs 73, open tasks 58 vs 80, current step 71 vs 83" src="docs/by-type-light.svg">
</picture>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/by-age-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/by-age-light.svg">
  <img alt="Recall by how old the info is, built-in vs better-compaction. Oldest third of the stretch 40 vs 76, middle third 60 vs 84, newest third 69 vs 84, one compaction earlier 12 vs 58, two compactions earlier 10 vs 49" src="docs/by-age-light.svg">
</picture>

## cost and speed

It costs about 9% more usage. Most of that is the Sonnet summaries and having more left in the context after a compaction, about 19k more than the built-in one leaves for me (that varies a lot).

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/size-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/size-light.svg">
  <img alt="Histogram of what 99 built-in compactions left, median 26k tokens, most between 15k and 40k, one over 100k. better-compaction is marked at up to 45k" src="docs/size-light.svg">
</picture>

Compaction usually takes 15 to 35 s for me, the built-in one around 2 min. Worst case is about 2 min too, when hardly anything got summarized in the background first, like an old session you just resumed. It stops waiting after 2 min (`compactWaitSeconds`) and uses short stand-ins for what isn't done. If the plugin fails the full built-in one runs after it, so that one is slow. Turn `skipBuiltinSummary` off if you want Claude Code's full summary ready first every time, then it's as slow as before.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/time-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/time-light.svg">
  <img alt="Seconds per compaction. Built-in median 114 s, middle half 90 to 156 s, range 51 to 297 s. better-compaction median 21 s, middle half 17 to 34 s, range 15 to 125 s, 5 real compactions, the slow one had nothing ready. better-compaction with skipBuiltinSummary off the same as built-in" src="docs/time-light.svg">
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

Tested on Claude Code 2.1.348, headless on Windows. Haven't tried it in VS Code or the desktop app yet.

## settings

| setting | default | |
| --- | --- | --- |
| `enabled` | on | off = normal compaction |
| `budgetTokens` | 45000 | how much it keeps after a compaction |
| `summarizer` | sonnet | `sonnet`, `haiku` (10x cheaper, bit worse) or `script` (no model, forgets more old stuff) |
| `skipBuiltinSummary` | on | skip Claude Code's own full summary so compaction takes seconds, off = wait for it every time |
| `naturalBreak` | on | compact when idle and near the limit |
| `naturalBreakPercent` | 90 | how near |
| `prepareInBackground` | on | write summaries in the background |
| `prepareFromPercent` | 50 | start writing them at this % of the limit |
| `compactWaitSeconds` | 120 | max wait for missing summaries |
| `bashTrim` | on | trim long Bash output, full output goes to a file |
| `bashTrimChars` | 10000 | trim above this many characters |
| `charsPerToken` | 2.4 | for size estimates |
| `cacheDir` | empty | where summaries and logs go, empty = the plugin's data folder |
| `retentionDays` | 30 | delete cached stuff not used for this long |
| `recall` | on | gives Claude a tool to search all your old chats |
| `debugForceFallback` | off | makes compaction fail on purpose, for testing |

There's also a recall tool. Claude can search every earlier chat on your machine by words or dates and read around a hit, so stuff from a month ago is a search away instead of gone. It builds its own small index in the background and only reads Claude Code's transcripts, never changes them.

Summaries and the index stay on your machine. Summaries get deleted after 30 days unused. No telemetry, the only calls are Claude Code's own model calls on your account.

## uninstall

```
/plugin uninstall better-compaction
```

The cache is in `plugins/data/` in your Claude config folder if you want that gone too.

Run the tests with `claude plugin test .`

MIT
