---
name: source-control
description: 在代码仓库里看状态、开分支、提交、推送，或用 gh 处理 PR、issue、CI 时用。
---

# 源代码管理

先读 `coding-agents`。多文件、要跑很久的编码任务交给 Claude Code 或 Codex，它在自己的 worktree 里做，按约定不提交。你在它的 worktree 里检查完，再按这里提交；小改可以直接做，但同样守下面的规矩。

## 动手前

- 先看：`git status --short`、`git branch --show-current`、`git log --oneline -5`。确认在哪个仓库、哪个分支、有没有没提交的改动。
- 工作区有用户没提交的改动：不要覆盖、不要清理、不要顺手提交。只 `git add` 自己改的路径；`git diff` 里混着别人的改动就停下来问。
- 新任务从当前分支开 `agent/<短名>`，除非用户指定分支。不直接在 main/master 上提交。
- 不是 git 仓库、或处在 detached HEAD：先问用户，不要自己 `git init` 或切分支。
- 改代码前读项目的 AGENTS.md、README 和相关文件；不确定构建/测试命令就看 package.json 或 Makefile。

## 提交

- 提交前看 `git diff --cached`，确认没有密钥、临时文件、无关格式化。
- 第一行用命令式说清改了什么，短句；需要时空一行写原因。不要写 “update”“fix”“changes” 这种看不出内容的标题。
- 一个提交做一件事，不要把无关改动混进来。项目自己规定了提交格式就照它。
- 提交后 `git status` 确认干净，告诉用户提交号、分支和改了什么。

## 推送、合并、PR

- **push、合并、rebase 到共享分支、发 PR 之前先问用户。** 用户没明确说，就停在本地提交。
- 不 force push（`--force`、`--force-with-lease` 都不用）。不删远程分支，不改 tag。
- GitHub 用 `gh`。只读的 `gh pr view`、`gh pr checks`、`gh pr diff`、`gh issue view` 可以直接用；`gh pr create`、`gh pr merge`、`gh issue close`、`gh release create` 这些写操作先问用户。
- `gh` 没登录时告诉用户运行 `gh auth login`，不要向用户要 token，也不要把 token 写进命令或文件。
- push 被拒、有冲突、CI 失败：读错误再处理，不要用强推或跳过检查蒙混过去。解决不了就如实说。

## 不要做

- 不 `git reset --hard`、`git checkout -- .`、`git restore .`、`git clean -fd` 去“整理”用户没提交的东西。
- 不在用户没让动的分支、worktree、远程上操作。
- 不提交 `.env`、密钥、token、数据库或构建产物，除非项目本来就要。
- 不把合并冲突用“选一边”草草了事；看不懂就问。
