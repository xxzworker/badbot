#!/usr/bin/env bash

set -euo pipefail

usage() {
  printf '用法：%s <目标目录> [--author "Name <email>"]\n' "$0" >&2
}

if (( $# < 1 || $# > 3 )); then
  usage
  exit 2
fi

target=$1
shift
author='BadBot contributors <279163473+xxzcode@users.noreply.github.com>'
if (( $# > 0 )); then
  if [[ $# != 2 || $1 != '--author' ]]; then
    usage
    exit 2
  fi
  author=$2
fi

author_pattern='^.+ <([^<>[:space:]]+@[^<>[:space:]]+)>$'
if [[ ! $author =~ $author_pattern ]]; then
  printf '错误：作者必须是 Name <email> 格式。\n' >&2
  exit 2
fi
author_email=${BASH_REMATCH[1]}
author_name=${author% <*}

if [[ -L $target ]]; then
  printf '错误：目标目录不能是符号链接：%s\n' "$target" >&2
  exit 2
fi
if [[ -e $target && ! -d $target ]]; then
  printf '错误：目标路径不是目录：%s\n' "$target" >&2
  exit 2
fi
if [[ -d $target ]] && find "$target" -mindepth 1 -print -quit | grep -q .; then
  printf '错误：目标目录必须不存在或为空：%s\n' "$target" >&2
  exit 2
fi

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
repo_root=$(cd -- "$script_dir/.." && pwd)
exclude_file=$script_dir/public-exclude.txt

mkdir -p -- "$target"
target=$(cd -- "$target" && pwd)

git -C "$repo_root" archive --format=tar HEAD | tar -xf - -C "$target"

remove_rule() {
  local rule=$1
  local path=$target/${rule%/}
  if [[ $rule == 'docs/screenshots/*' ]]; then
    if [[ -d $target/docs/screenshots ]]; then
      find "$target/docs/screenshots" -mindepth 1 -maxdepth 1 \
        ! -name readme -exec rm -rf -- {} +
    fi
  elif [[ -e $path ]]; then
    rm -rf -- "$path"
  fi
}

while IFS= read -r rule || [[ -n $rule ]]; do
  [[ -z $rule || ${rule:0:1} == '#' ]] && continue
  remove_rule "$rule"
done < "$exclude_file"

# AGENTS.md is deliberately removed from the archive and restored from the
# checked-in simplified version so an internal contributor guide cannot leak.
cp -- "$repo_root/scripts/public-AGENTS.md" "$target/AGENTS.md"

# The repository the export is published as; its owner is public by design.
public_repo=$(node -p 'const p = require(process.argv[1]).build.publish; `${p.owner}/${p.repo}`' "$repo_root/packages/desktop/package.json")

# Identity words come from this repository's history; exit 2 means warnings only (printed for a human).
scan_status=0
bash "$script_dir/scan-public.sh" "$target" --repo "$repo_root" --public-repo "$public_repo" || scan_status=$?
if (( scan_status != 0 && scan_status != 2 )); then
  printf '错误：公开导出未通过扫描。\n' >&2
  exit 1
fi

git -C "$target" init -q
git -C "$target" add -A
GIT_AUTHOR_NAME=$author_name GIT_AUTHOR_EMAIL=$author_email \
GIT_COMMITTER_NAME=$author_name GIT_COMMITTER_EMAIL=$author_email \
  git -C "$target" commit -q -m 'Prepare public source export'

if ! node "$script_dir/check-public-export.mjs" "$target" --author "$author_name <$author_email>"; then
  printf '错误：导出后的提交身份或文件清单不对，不要推送这个目录。\n' >&2
  exit 1
fi

file_count=$(find "$target" -path "$target/.git" -prune -o -type f -print | wc -l | tr -d ' ')
tree_size=$(du -sh "$target" | awk '{print $1}')
printf '导出完成：%s 个文件，%s\n' "$file_count" "$tree_size"
printf '提交：%s\n' "$(git -C "$target" rev-parse --short HEAD)"
printf '远程：%s\n' "$(git -C "$target" remote)"
