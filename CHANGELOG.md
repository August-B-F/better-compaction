# Changelog

## 0.1.0

First version.

- Replaces what a compaction leaves behind with a history rebuilt from the whole session: the newest blocks as a cleaned log, older ones as light, heavy and one-line summaries, all within 45k tokens. Same layout as the benchmark winner (B45).
- Summaries by Sonnet (default), Haiku, or a script with no model call. Written in the background and cached on disk by block, so resumed sessions reuse them.
- Compacts at a natural break when the session is idle and past 90% of the auto-compact point.
- Falls back to Claude Code's own result on any error, timeout or size overrun, and logs why.
- Trims long Bash output (start, error lines, end) and saves the full output to a file.
- Deletes cached files not used for 30 days.

Changes from the benchmark setup: size estimates use 2.4 characters per token (the benchmark fitted 2.6), summaries run with thinking on at medium effort through Claude Code's own model call, blocks whose summary keeps failing get plain stand-ins, and the history tells Claude where the full transcript is.
