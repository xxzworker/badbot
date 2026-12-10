---
name: agent-team
description: 同时派几个编码 agent 并行干活、中途改它们的要求、回答它们的提问，或驱动只能在终端里交互的 agent。
---

# Agent team

Read `coding-agents` first: preflight, worktrees, the start commands and the checks on finish all come from there. This adds what one agent alone does not need: several at once, a clear status from each, changing course mid-run, and agents that only run in a terminal. Everything here is plain `bash` / `ssh` background jobs; when an agent's command line changes, only the command changes.

## 1. Status line

Add these lines to the prompt rules from `coding-agents`, for every worker:

```
The first line of your final answer is exactly one of: STATUS: done / STATUS: question / STATUS: failed.
STATUS: question: then the question and 2 to 4 short options. Stop there; you will be resumed with the answer.
```

The `[JOB]` note brings the answer from its first line, so the status is the first thing you read. No status line (the agent crashed or was cut off): treat it as failed and read the log tail.

pi as a worker (where `pi` is installed and logged in):

```sh
cd "<WT>" && pi -p --session-id <UUID> -- "$(cat "<prompt file>")" > "<slug>.last.md" 2>&1; echo; echo '[pibot:result]'; cat "<slug>.last.md"; echo; echo "[pi session <UUID> · worktree <WT>]"
```

It prints nothing until it ends, so expect `[JOB:quiet]` notes on long work. Continue it with the same `--session-id` in the same worktree.

## 2. Several at once

1. Split the work into parts that touch different files. Two parts editing the same file: make them one part, or run them one after the other.
2. One worktree, one session id and one background job per part (`agent/<slug>-<part>`), at most 4 at a time. Title each job with its part.
3. Tell the user in one line which parts are running where, then end your turn.
4. Each job wakes you on its own. `STATUS: done`: check that part as in `coding-agents` step 5 and say at most one line ("2/3 好了") until the last one. `question` or `failed`: tell the user right away; the other workers keep running.
5. When all are done, integrate: commit each part on its own branch (you commit, the workers do not), make `agent/<slug>-all` from the user's base branch in a new worktree, merge the part branches into it, and run the tests there. A conflict: resolve it if it is mechanical, otherwise resume the worker that owns the file with the conflict. Report one result. Never merge into the user's branch unasked.

## 3. Change course mid-run

A headless agent reads nothing new once started. To redirect it:

1. `stop_job <id>`. Its session is saved up to where it stopped.
2. Continue it as in `coding-agents` step 6, with a prompt that starts: `You were stopped mid-task. Run git status to see what is already done, then: <new instruction>`. Keep the status lines.

Only stop for a real change of direction (the user asked, or it is clearly going the wrong way). An addition that can wait goes into the next resume after it finishes. A BadBot helper takes a message while it runs: `message_subagent`.

## 4. Questions

`STATUS: question`: ask the user with `ask_user` (the worker's options), then resume that worker with the answer. Answer it yourself only when the user already decided it in this chat, and say so in one line.

## 5. Agents that only run in a terminal

For an agent with no `-p` / `exec` mode, or one the user wants to watch. Needs `tmux` on that machine (`command -v tmux`); without it, tell the user. `<S>` is the slug.

Start (foreground, returns at once):

```sh
tmux new-session -d -s <S> -x 200 -y 50 -c "<WT>" '<agent command>'
```

Send a message (write it to a file first, so quoting cannot break it):

```sh
tmux load-buffer -b <S> "<message file>" && tmux paste-buffer -d -b <S> -t <S> && sleep 1 && tmux send-keys -t <S> Enter
```

Wait, with `bash` and `background: true`. The job ends when the screen has not changed for 30 seconds (the agent is idle or waiting for input), or the session ends, and that wakes you with the screen:

```sh
prev=; same=0; while tmux has-session -t <S> 2>/dev/null; do cur=$(tmux capture-pane -p -t <S> | cksum); if [ "$cur" = "$prev" ]; then same=$((same+1)); else same=0; prev=$cur; fi; [ $same -ge 6 ] && break; sleep 5; done; echo '[pibot:result]'; tmux capture-pane -p -t <S> -S -80 2>/dev/null || echo '(session ended)'
```

Read the screen: finished, asking a question, or asking permission. Answer a permission prompt (`tmux send-keys -t <S> <key>`) only for what the user allowed; otherwise ask the user. Then send the next message and wait again. A quiet screen can also be a long silent build: check `git -C <WT> status --short` before you decide it is stuck. When done: `tmux kill-session -t <S>`.
