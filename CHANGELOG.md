# Changelog

## 0.1.3

- Every older stretch gets one line under its header on what it covered, written by the summariser model in the background and cached. These lines are counted first and never dropped, so a long session no longer loses its oldest stretches completely. If a line isn't ready, a script line listing the requests stands in.

## 0.1.2

- When a compaction has to write summaries itself and runs out of time, the finished work is kept now. Each batch is done all the way before the next starts, newest blocks first, half-done summaries are reused on the next try, and anything still missing gets the script summary instead of a cut of the raw log. Before this, a compaction with nothing prepared could spend 2 min on Sonnet and then show none of it.

## 0.1.1

- `skipBuiltinSummary` is on by default now. Compaction takes a few seconds instead of about 2 min, and the full built-in compaction still runs if better-compaction fails.

## 0.1.0

First version.

- Replaces what a compaction leaves behind with a history rebuilt from the whole session. The newest blocks stay word for word, older ones get light, heavy and one-line summaries, all within 45k tokens.
- Summaries by Sonnet (default), Haiku, or a script with no model call. Written in the background and cached on disk by block, so resumed sessions reuse them.
- Compacts at a natural break when the session is idle and past 90% of the auto-compact point.
- Falls back to Claude Code's own result on any error, timeout or size overrun, and logs why.
- `skipBuiltinSummary` setting, off by default. When on, Claude Code's own step only runs over the newest messages, so compaction takes seconds. The full built-in compaction still runs if better-compaction fails.
- Trims long Bash output (start, error lines, end) and saves the full output to a file.
- Reads big transcripts fast enough for the hook time limit, about 3 s per 50 MB, and only the new lines after that.
- Deletes cached files not used for 30 days.

Size estimates use 2.4 characters per token, summaries run with thinking on at medium effort through Claude Code's own model call, blocks whose summary keeps failing get plain stand-ins, and the history tells Claude where the full transcript is.
