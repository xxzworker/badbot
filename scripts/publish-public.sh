#!/usr/bin/env bash
# Publish origin/main of this private repository as the public repository's single root commit.
#
#   bash scripts/publish-public.sh [--replace-public-history]
#
# Development stays here; the public repository is a one-way export. Each run exports origin/main
# (scan + identity/manifest check, see export-public.sh), then replaces the public main with that one
# commit. External pull requests are merged on the public side, copied back here as ordinary commits,
# and only then published again. If the public main holds more than the single export commit, the run
# stops so those commits are not lost; add --replace-public-history once they are back in this repo.

set -euo pipefail

replace=0
case "${1:-}" in
  '') ;;
  --replace-public-history) replace=1 ;;
  *) printf '用法：%s [--replace-public-history]\n' "$0" >&2; exit 2 ;;
esac

repo_root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
work=$(mktemp -d "${TMPDIR:-/tmp}/badbot-publish-XXXXXX")
cleanup() {
  git -C "$repo_root" worktree remove --force "$work/src" >/dev/null 2>&1 || true
  rm -rf -- "$work"
}
trap cleanup EXIT

# Publish only what is pushed: a clean checkout of origin/main, never the local working tree.
git -C "$repo_root" fetch -q origin main
source_commit=$(git -C "$repo_root" rev-parse --short origin/main)
git -C "$repo_root" worktree add -q --detach "$work/src" origin/main

bash "$work/src/scripts/export-public.sh" "$work/out"

public_repo=$(node -p 'const p = require(process.argv[1]).build.publish; `${p.owner}/${p.repo}`' "$work/src/packages/desktop/package.json")
url="git@github.com:$public_repo.git"

if git -C "$work/out" fetch -q "$url" main 2>/dev/null; then
  count=$(git -C "$work/out" rev-list --count FETCH_HEAD)
  if [[ $(git -C "$work/out" rev-parse 'FETCH_HEAD^{tree}') == $(git -C "$work/out" rev-parse 'HEAD^{tree}') && $count == 1 ]]; then
    printf '公开仓库 %s 已经是 origin/main（%s）的内容，不用推。\n' "$public_repo" "$source_commit"
    exit 0
  fi
  if (( count > 1 && replace == 0 )); then
    printf '错误：公开仓库 %s 的 main 上有 %s 个提交，不止一个导出提交（可能合并了外部 PR）。\n' "$public_repo" "$count" >&2
    printf '先把这些改动搬回私有仓库并推到 origin/main，再加 --replace-public-history 重跑。\n' >&2
    exit 1
  fi
fi

git -C "$work/out" push -q --force "$url" HEAD:main
printf '已发布：https://github.com/%s  提交 %s（来自 origin/main %s）\n' \
  "$public_repo" "$(git -C "$work/out" rev-parse --short HEAD)" "$source_commit"
