---
name: coding-agents
description: 多文件或要跑很久的编码活（写、改、重构、修 bug）和「接着改」：交给 Claude Code 或 Codex，没有就交给子助手。
---

# Coding agents

Use for multi-file or long coding work. Small edits (one file, a few lines): do them directly with `edit`.

## 1. Preflight (once per machine per chat)

Run with `bash`, on the machine where the code lives:

```sh
command -v claude && claude auth status | head -3
command -v codex && codex login status
```

Pick the agent:

1. The user named one: use it. If it is not installed or not logged in, tell the user the exact command to run on that machine (`claude login` or `codex login`) and stop.
2. Otherwise Claude Code if logged in, else Codex if logged in.
3. Neither: use `run_subagent` with `background: true` (a BadBot helper with your model and tools). Its file tools only reach your working directory, so make that worktree under `./agent-worktrees/` (bash starts there) instead of `$HOME`. Give it the same rules and task text as in step 3, with the worktree path. Only in a direct chat; in a group chat, do small parts yourself and tell the user that `claude login` or `codex login` on that machine gives a stronger coder.

Never ask for an API key in chat. Not a git repo: stop and tell the user. Do not `git init` unasked.

## 2. Isolate

Never run in the user's checkout. Make a worktree:

```sh
mkdir -p "$HOME/agent-worktrees" && git -C <repo> worktree add "$HOME/agent-worktrees/<repo>-<slug>" -b agent/<slug>
```

`<slug>`: short kebab-case from the task. If the branch exists, pick a new slug. Generate the session id once: `uuidgen | tr A-Z a-z` (or `python3 -c 'import uuid;print(uuid.uuid4())'` where uuidgen is missing).

## 3. Start (always in the background)

Run the job command with `bash` and `background: true`, plus a `title`. On a machine you are not bound to, use the `ssh` tool with that `host` and `background: true` (run the preflight, the worktree commands and `git` checks there with the same `ssh` tool, in the foreground). Never run the agent in the foreground: it is stopped after two minutes.

Pass the prompt by heredoc inside the job command, so quoting cannot break it. Claude Code:

```sh
cat > "$HOME/agent-worktrees/<slug>.prompt.md" <<'PIBOT_END'
<PROMPT>
PIBOT_END
cd "$HOME/agent-worktrees/<repo>-<slug>" && { claude -p --session-id <UUID> --permission-mode acceptEdits --permission-prompts none --allowedTools 'Bash(git status *)' 'Bash(git diff *)' 'Bash(git log *)' 'Bash(pnpm *)' 'Bash(npm *)' 'Bash(npx *)' 'Bash(node *)' 'Bash(rg *)' 'Bash(python *)' 'Bash(python3 *)' 'Bash(pytest *)' 'Bash(uv *)' 'Bash(go *)' 'Bash(cargo *)' 'Bash(make *)' --output-format stream-json --verbose < "$HOME/agent-worktrees/<slug>.prompt.md"; echo $? > "$HOME/agent-worktrees/<slug>.exit"; } | tee "$HOME/agent-worktrees/<slug>.events.jsonl"; echo; echo '[pibot:result]'; tail -n 1 "$HOME/agent-worktrees/<slug>.events.jsonl" | python3 -c 'import json,sys;print(json.load(sys.stdin).get("result",""))' 2>/dev/null; echo "[claude session <UUID> · worktree $HOME/agent-worktrees/<repo>-<slug>]"; exit "$(cat "$HOME/agent-worktrees/<slug>.exit" 2>/dev/null || echo 1)"
```

Codex:

```sh
cat > "$HOME/agent-worktrees/<slug>.prompt.md" <<'PIBOT_END'
<PROMPT>
PIBOT_END
cd "$HOME/agent-worktrees/<repo>-<slug>" && codex exec --sandbox workspace-write -o "$HOME/agent-worktrees/<slug>.last.md" - < "$HOME/agent-worktrees/<slug>.prompt.md" 2>&1; status=$?; echo; echo '[pibot:result]'; cat "$HOME/agent-worktrees/<slug>.last.md"; echo; echo "[codex · worktree $HOME/agent-worktrees/<repo>-<slug>]"; exit $status
```

- Both stream progress into the job log (Claude as JSON events), so `check_job` shows what it is doing and BadBot notices when it goes quiet. The final answer comes after the `[pibot:result]` line; the `[JOB]` note brings what follows that line from its start, so keep the marker in every run and resume command.
- The job succeeds or fails with the agent's own exit status: keep the `.exit` file or `status=$?` and the final `exit`, or a failed run shows as done.
- Always `-p` / `codex exec`. Bare `claude "..."` or `codex` waits for input forever in a background job.
- Claude: `acceptEdits` alone does not allow shell commands; `--allowedTools` lets tests run. `--permission-prompts none` denies the rest instead of hanging.
- `--resume` must repeat `--permission-mode`. Codex has no session-id flag; resume with `codex exec resume --last` in the same worktree.
- `title`: `Claude <slug> <UUID>` or `Codex <slug>`, so "接着改" can find it.

The `<PROMPT>` must start with these rules, then the task:

```
You work in the git worktree <WT> (branch agent/<slug>).
Only read and write files inside it. Never open files outside it, and never read BadBot's data directory or any secrets or key files.
Do not commit, push, merge, or touch other branches. Leave changes uncommitted.
Run the project's own tests or type check before you finish. If you cannot, say so.
If you need a decision from the user, do the parts you can, then stop and end with the question and 2 to 4 short options.
Final answer: at most 10 short lines (what changed, files, test result, what is left). No long logs.
Task: <the user's request, restated in full>
```

## 4. After start

Tell the user in one short line that it is running in `<worktree>`, roughly how long it will take and when you will report, then end your turn. BadBot wakes you with a `[JOB]` note when the job ends, and with a `[JOB:quiet]` note if it prints nothing for 5, then 15, then 30 minutes. Do not `sleep` and do not poll `check_job`. The user can see its current step on the job bar meanwhile. Otherwise speak only on finish, a question, an error, or when the user asks.

User asks for progress: `check_job <id>` (the log tail shows its latest steps) and `git -C <worktree> status --short`. Answer in 1 to 2 plain lines (what it is doing, files touched so far). Never paste the JSON.

Quiet notice: a long build or test can be silent. Check `git -C <worktree> status --short`, tell the user in one line, and offer `stop_job` and a smaller task. Do not stop it unasked.

If the agent fails or hangs, offer to run it again or ask the user. Do not quietly write the code yourself instead.

`[JOB:unknown]` means BadBot restarted while the agent ran (a local agent was most likely stopped with it). The worktree and the agent's session survive: check `git -C <worktree> status --short` to see how far it got, tell the user, and offer to continue as in step 6.

## 5. On finish

Do not just relay its summary; check the work yourself. Read the job tail, then run `git -C <worktree> status --short` and `git -C <worktree> diff --stat`, read the diff of the main files, and run the project's tests or type check in the worktree yourself. Reply in 2 to 5 lines: what changed, branch and worktree, your test result, and anything missing or different from what the user asked. Offer the full `git diff`.

A change to a web page: add to the prompt "Start the dev server and check the page in a browser with `npx -y @playwright/cli` (`--help` lists the commands; a project on a new Playwright also has `npx playwright cli`): open the page, `snapshot`, click through the change, `screenshot`, `close`." It is a throwaway in-memory browser: never `--persistent`, `--profile` or the user's own Chrome, and no logins. Check it yourself the same way when the agent did not. The user's real browser tasks go to the `browser` helper, not here.

If the agent ended with a question, ask the user with `ask_user` (its options), then continue with the answer as in step 6.

On failure, show the error line and the fix: not logged in (`claude login` / `codex login` on that machine), worktree or path error, killed or no output (task too big: split it), failed tests (name them; offer "接着改").

## 6. Continue ("接着改")

Take the UUID and worktree from the job title. Write the new request to a fresh prompt file, then run in the same directory:
`cd "<worktree>" && { claude -p --resume <UUID> --permission-mode acceptEdits --permission-prompts none --allowedTools <same list> --output-format stream-json --verbose < "<new prompt file>"; echo $? > "<new exit file>"; } | tee <new events file>`, then the same `[pibot:result]`, result and session lines as in step 3, and `exit` with the status in `<new exit file>`.
Codex: `cd "<worktree>" && codex exec resume --last -o "<last file>" - < "<new prompt file>" 2>&1; status=$?; echo; echo '[pibot:result]'; cat "<last file>"; exit $status`.
BadBot helper: Reuse the existing background helper for the same workstream instead of starting a fresh one. While it is running, use `message_subagent({ id: "<job id>", text: "<new request>" })`. After it has ended, use `run_subagent({ resume: "<job id>", task: "<new request>", background: true })` to continue with its saved context. Repeat the original role if one was set, and keep the same worktree restrictions in the task. A resumed background call returns a new job id; use that id for the next follow-up. If the old session is unavailable, report that limitation before starting a new helper with the prior result as `context`.
