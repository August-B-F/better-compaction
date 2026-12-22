# Changelog

## 0.1.11

- Fixed the plugin missing parts of a session. When Claude runs several tools at once only one of the results was in the rebuilt history, the rest were gone, about 3 or 4% of all results in my sessions. They're all there now.
- Everything after the plugin's own first compaction counted as one big part, so none of it got the one line that older parts are supposed to keep. Now every compaction splits it like it should.
- If a line was missing from the transcript, after a crash for example, or written twice, everything before it was ignored. In my longest session the plugin only saw 601 of my 1,119 messages because of that. It reads the whole thing now.
- The recall quiz is 0.7 points lower on 1,032 questions (0.4 on the usual 576), the results that came back take a bit of room from older stuff. Compaction time is the same, except in that huge session where it takes about 0.2 s longer since there's twice as much to read.
- An agent that's still waiting on its own background work doesn't get counted as finished anymore in the where-things-stand part.
- The history could end up 1 or 2 tokens over the budget from rounding, and then you got the slow built-in compaction instead. Fixed.

## 0.1.10

- Summaries are written by Sonnet 5.6 now instead of 5.5. I ran the recall quiz on both, 576 questions, and it's the same (78.5 vs 78.4). The difference is it gets less wrong. In 72 random blocks it had 13 wrong or made up facts and 5.5 had 35, and only 1 of them was a big one compared to 8. Speed is about the same.
- 5.6 can put a block's text under the block before it and call the real one empty. It did that in 1 of 120 blocks. If a long block comes back with almost nothing, both get asked for again, alone.

## 0.1.9

- New where-things-stand part at the end of the history. It lists the background agents and jobs with no finish seen yet, what's scheduled, the files this session changed that git still shows as uncommitted, and the questions in Claude's last reply. It all comes from the transcript and `git status`, no model, so it doesn't guess. If it can't tell, it leaves that bit out. On 36 real points the questions about what was still running went from 68% right to 90%. Turn it off with `stateBlock`, or just the git part with `stateGit`.
- Your typed messages never get cut anymore. Before, a long one lost its middle, and one of mine lost about 1,300 characters. Only pasted text over 1,000 characters gets shortened now.
- Every stretch header has its dates and every block line its date and time.
- In the VS Code extension the idle compaction can't compact by itself. The extension runs Claude Code as an SDK session and plugins aren't allowed to start a compaction there, so it sends `/compact`, which shows as a prompt row. That was already happening, now the log says why, once. Other errors get logged and don't send `/compact` anymore. Turn `naturalBreakCommand` off and those sessions wait for Claude Code's own auto-compaction instead.
- A toast when a session still runs an older plugin version than the installed one. One of my sessions was still on 0.1.1 after I updated, which is why its compactions looked off. Log rows have the version on them now.
- Recall quiz the same as 0.1.8 (78.6 vs 78.3, that's noise). Picking up after a compaction got a bit better, the judge preferred 0.1.9 in 158 of 432 tries and 0.1.8 in 121, the rest were ties. Compaction time is the same, the new part adds about 20 ms.

## 0.1.8

- A compaction doesn't wait for Sonnet anymore when only one summary or stretch line is missing. That one gets a quick script version and Sonnet writes the real one right after, so the next compaction has it. For 3 of my last 5 compactions that's 2 to 4 s instead of 15 to 21 s. The other 2 had a lot missing and still wait like before, up to `compactWaitSeconds`. I ran the recall quiz on it first. Not waiting for one missing summary scored the same as waiting (0.2 points lower, that's noise), not waiting for seven lost 2 points overall and 11 on the oldest part. So it only skips the wait for one. The new `quickCompactMax` setting changes that number, 0 waits every time like 0.1.7.
- It also waits when the script version is so long it would push old blocks out.
- A stretch where you never typed anything, only tool runs, gets a script line from the replies now, so every older stretch has a line.

## 0.1.7

- New recall tool. Claude can search all your earlier chats on this machine by words and dates, and open the part around a hit. The index is built in the background, in small slices so it never holds anything up, and only reads Claude Code's transcripts. A forked session's copied messages show once. Turn it off with the `recall` setting.

## 0.1.6

- The rebuilt history now goes into Claude Code's own summary row instead of a message of its own. So the chat shows the normal collapsed "Compacted" line again, not a big user bubble with the whole history in it. Claude still reads the full rebuilt history. If that row ever doesn't come through you get a toast and Claude Code's own summary is used.
- The note on top of the history now tells Claude to just keep going after a compaction, no "picking this back up" and no recap.

## 0.1.5

- Fixed long sessions losing all recent detail. When even one line per block didn't fit, every block got cut to one line and no recent chat was left word for word. Now the newest 40% of the budget always stays as the cleaned chat and the oldest blocks get dropped instead, their part of the session keeps its one line. On 10 real points from long sessions, questions about the current state went from 73% right to 95%, and the uncompacted history got 93%. Shorter sessions that already fit are unchanged.

## 0.1.4

- New one-line summary prompt. The old one repeated your request, which is already shown word for word right above the line, so lines came out crammed. The new lines skip the request and keep the result plus the next most important fact, with the numbers. Tested against three other prompts on the recall quiz, it kept the most and read the best.
- Blocks summarised by an older version keep their longer summaries, only the one-liner gets written again.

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
