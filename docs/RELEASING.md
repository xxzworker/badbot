# 发版检查清单

本文只写发版前的检查流程，不包含发布动作：不推 npm，不建 GitHub release，不打 tag。检查全部通过后，由负责人决定怎么发。

命令都在仓库根目录执行，可以逐条复制。标 **人工** 的步骤没有命令，要自己看一眼。

## 1. 门禁

```sh
pnpm install --frozen-lockfile
pnpm -r --filter @pibot/protocol --filter @pibot/core --filter @pibot/server build
pnpm typecheck
pnpm test
```

CI 在 `UTC` 和 `Asia/Shanghai` 两个时区各跑一遍单元测试，本机也跑一遍另一个时区：

```sh
TZ=Asia/Shanghai pnpm test
TZ=UTC pnpm test
```

## 2. 构建、chaos 和 e2e

```sh
pnpm build
pnpm --filter @pibot/chaos test
pnpm e2e
```

`pnpm e2e` 第一次需要安装浏览器：`pnpm --filter @pibot/e2e exec playwright install chromium webkit`。

## 3. 体积和启动预算

在 `pnpm build` 之后：

```sh
pnpm budgets
```

量四项：web 首屏 gzip、web 全部 JS gzip、服务启动到就绪的耗时、服务启动后的 RSS。任何一项超标就以非零退出，并打印实测值和上限。上限和基线在 `scripts/budgets.mjs` 顶部。

- 启动耗时受机器影响很大，脚本取 3 次的中位数。偶尔超标先重跑一次；稳定超标才算回退。
- 优化让数字变小以后，在同一个提交里把上限调低。不要悄悄调高上限。

## 4. 依赖许可证

```sh
pnpm run licenses --check
```

重新扫描 `server`、`cli`、`desktop`、`web` 的生产依赖，做两件事：

- 出现 GPL、AGPL、LGPL、SSPL、BUSL、`UNLICENSED` 或没有许可证的包，就失败，并列出包名和是谁引进来的。例外写进 `scripts/licenses.mjs` 的 `ALLOWED`，每条写原因，由负责人批准。
- 和仓库里的 `THIRD_PARTY_NOTICES.md` 比较，不一致就失败。加了或升了依赖以后重新生成并提交：

  ```sh
  pnpm run licenses
  git add THIRD_PARTY_NOTICES.md
  ```

`THIRD_PARTY_NOTICES.md` 会随桌面应用（`Resources/`）和 Docker 镜像（`/app/`）一起分发。Electron 自带的许可证文件（`LICENSE.electron.txt`、`LICENSES.chromium.html`）由 electron-builder 放进安装包，不在这份清单里。

## 5. CLI 包和干净目录冒烟

```sh
pnpm pack:cli
PKG="$PWD/badbot-$(node -p "JSON.parse(require('fs').readFileSync('packages/cli/package.json', 'utf8')).version").tgz"
SMOKE="$(mktemp -d)" && cd "$SMOKE"
npm init -y >/dev/null
npm install --no-audit --no-fund "$PKG"
mkdir home
HOME="$SMOKE/home" ./node_modules/.bin/badbot --demo --no-open --port 18787 &
for i in $(seq 1 30); do curl -fs http://127.0.0.1:18787/healthz && break; sleep 1; done
kill %1
cd - >/dev/null
```

`curl` 应该打印出 `{"ok":true,...}`。冒烟完成后删掉刚才的临时目录和仓库根目录下的 `badbot-*.tgz`。

## 6. 桌面安装包

macOS 的 dmg 一条命令同时出 arm64 和 x64 两种架构：

```sh
pnpm --filter @pibot/desktop dist
ls packages/desktop/release/*.dmg
```

打包过程里 `stage-runtime` 会运行 `after-pack.cjs --check-staging`，检查失败会直接中断。

Windows（要在 Windows 上，或能跑 NSIS 的环境里）：

```sh
pnpm --filter @pibot/desktop dist:win
```

检查：

```sh
du -sh packages/desktop/release/*.dmg
for app in packages/desktop/release/mac*/BadBot.app; do
  test -f "$app/Contents/Resources/THIRD_PARTY_NOTICES.md" && echo "ok  $app" || echo "缺少许可证清单  $app"
  du -sh "$app"
done
```

冒烟，两种架构各装一遍；本机是 arm64，x64 用 Rosetta 打开：

```sh
open packages/desktop/release/mac-arm64/BadBot.app
open packages/desktop/release/mac/BadBot.app      # x64，目录名以实际输出为准
```

**人工：**

- 在 Finder 里确认新 logo 显示正常（图标、dmg 窗口）。
- logo 在程序坞、菜单栏托盘（明暗两种菜单栏）里的样子。
- 首次打开：未签名的包会被拦，右键 → 打开；能进入设置密码页面。
- 本机模式能发一条消息，收到回复（可设置 `PIBOT_FAKE_MODEL=1` 离线演示）。

## 7. Docker

```sh
docker build --tag pibot:release .
docker run -d --name pibot-release -p 127.0.0.1:18788:8787 pibot:release
for i in $(seq 1 30); do curl -fs http://127.0.0.1:18788/healthz && break; sleep 1; done
docker exec pibot-release test -f /app/THIRD_PARTY_NOTICES.md && echo "许可证清单在镜像里"
docker rm -f pibot-release
```

`curl` 应该打印出 `{"ok":true,...}`。再按 README 走一遍 compose 流程：

```sh
docker compose up -d --build
docker compose exec pibot node packages/server/dist/admin.js set-password
curl -fs http://127.0.0.1:8787/healthz
docker compose down
```

可选的镜像变体，发版前至少构建一次：

```sh
docker build --build-arg WITH_BROWSER=1 --tag pibot:release-browser .
docker build --build-arg WITH_FFMPEG=1 --tag pibot:release-ffmpeg .
```

## 8. 真实模型冒烟

需要真实密钥，不进 CI，也不要把密钥写进仓库、文档或命令历史。密钥放在 `.env`（已被 git 忽略）或当前 shell 里：

| 环境变量 | 用途 |
|---|---|
| `DEEPSEEK_API_KEY` | `*.smoke.ts` 和手工场景用的默认模型 |
| `IMAGE_API_KEY` | 生图（如果配了） |
| `TRANSCRIBE_API_KEY` | 语音转文字（如果配了） |
| `SEARCH_API_KEY` / `TAVILY_API_KEY` / `BRAVE_API_KEY` | `web_search`（任选一个） |

自动部分。`*.smoke.ts` 不在 vitest 默认的 include 里，用一份临时配置运行；没有密钥时会全部跳过：

```sh
CFG="$(mktemp -d)/smoke.config.mjs"
echo 'export default { test: { include: ["src/**/*.smoke.ts"] } };' > "$CFG"
pnpm --filter @pibot/core exec vitest run --config "$CFG"
```

另有一条服务端 WebSocket 冒烟，先启动服务：

```sh
pnpm --filter @pibot/server build
PIBOT_DATA_DIR="$(mktemp -d)" pnpm --filter @pibot/server exec node dist/main.js &
pnpm --filter @pibot/server run smoke:ws
kill %1
```

**人工：** 逐条跑这些场景（普通问答、定时任务与免打扰、长任务插话、审批、后台任务、记忆、群聊、`web_search` 和生图、Telegram），每条记下首字时间、总时长和有没有出错。跑完后看缓存命中率，系统提示要保持固定：

```sh
sqlite3 <数据目录>/pibot.db "SELECT date, bot_id, model, turns, input_tokens, cache_read_tokens, ROUND(100.0 * cache_read_tokens / NULLIF(input_tokens + cache_read_tokens, 0), 1) AS cache_hit_pct FROM usage ORDER BY date DESC LIMIT 20;"
```

第二轮起命中率应 ≥ 70%。

## 9. 文档

**人工：**

- 把 README 里的命令逐条照着执行一遍（本地运行、Docker、`admin set-password`）。
- `docs/deploy.md`、`docs/desktop.md` 里的命令和说明与当前行为一致。
- 版本号、更新说明、`NOTICE` 和 `LICENSE` 是否需要更新。

## 10. 版本号和更新说明

- 改 CLI（`packages/cli/package.json`）和桌面端（`packages/desktop/package.json`）的版本号，按 semver 递增。npm 上发过的版本号（包括已经 unpublish 的）不能再用；桌面端靠 Releases 上的版本号判断有没有更新。
- 把 [CHANGELOG.md](../CHANGELOG.md) 的「未发布」改成这个版本号和日期。有数据库迁移时写明：升级后不能用旧版本打开数据目录，升级前先 `pnpm admin backup`。
- 同一个提交上打 tag：`git tag v<版本号>`。

## 11. 公开仓库

公开仓库 `xxzworker/badbot` 只有一个根提交，不带开发历史里的提交作者和本机路径：

```sh
OUT="$(mktemp -d)/badbot"
bash scripts/export-public.sh "$OUT"
```

脚本依次做三件事，任何一步不通过都不会留下能推送的目录：

1. 删掉 [scripts/public-exclude.txt](../scripts/public-exclude.txt) 里的路径，换上公开版 `AGENTS.md`。
2. 用 `scripts/scan-public.sh` 扫描。
   - 查的内容（规则见 `scripts/scan-public.mjs` 开头）：
     - 邮箱、本机路径（含 Windows 和 macOS）、主机名和机器名、手机号和社交账号
     - 公网 IPv4 和 IPv6、隧道域名、仓库地址
     - 密钥、JWT、凭据赋值、长十六进制串
     - 对不导出路径的引用
     - 文件名、图片元数据（GPS、设备序列号、路径）
   - 身份词（作者名、邮箱前缀、主机名、历史里出现过的用户名）每次从本仓库历史实时取，不写进任何文件。
   - 内部词和没确认过的截图只打印出来给人看，不算失败。
3. 提交后用 `scripts/check-public-export.mjs` 核对：
   - 只有一个提交，作者和提交者都是导出用的 noreply 地址。
   - 没有远程，也没有身份配置。
   - 每个文件都在 `scripts/public-manifest.txt` 声明的范围里，文件数和体积没有突增。

**人工：**

- 推之前看一眼 `git show --stat HEAD`。
- 扫描列出的截图逐张看过，确认没问题后，把 `shasum -a 256 <图片>` 的输出追加到 `scripts/public-images-reviewed.txt`。
- 扫描报了确认无害的内容（测试用的假密钥、上游依赖的作者邮箱等）：
  - 用 `bash scripts/scan-public.sh "$OUT" --repo . --public-repo xxzworker/badbot --print-allow` 打出条目，逐条确认后追加到 `scripts/public-scan-allow.txt`。
  - 每个条目是“规则 + 文件 + 原文”的哈希，只放过这一处原文；同一行里新加的内容照样会报。
  - 升级依赖、重新生成 `THIRD_PARTY_NOTICES.md` 以后，也要这样补条目。
- 文件数或体积超过上限、出现新目录时：确认新增的都该公开，再更新 `scripts/public-manifest.txt`。

开发留在本仓库，公开仓库是单向导出的产物，不直接改。同步一条命令：

```sh
bash scripts/publish-public.sh
```

它把 origin/main（不是本地工作区）导出、扫描、核对，再用这一个提交替换公开仓库的 main。公开历史永远只有一个根提交。

外部 PR 在公开仓库收：合并后把改动按普通提交搬回本仓库（cherry-pick 或手拷），推到 origin/main，再跑上面的命令。公开仓库的 main 上多于一个提交时脚本会停下，免得把还没搬回来的改动冲掉；确认都搬回来了，加 `--replace-public-history` 重跑。

## 全部通过之后

到这里检查结束。是否发布、发布到哪里、什么时候发，都由负责人决定。决定要发时按下面做。

## 怎么发

两个工作流都只能在 GitHub 的 Actions 页面手动运行；不勾 `publish` 时只构建、不发布，可以先空跑一次。

**桌面版**（Actions → Desktop release → 勾选 `publish`）：

- 三个平台分别构建，上传到同一个 Release `v<桌面端版本号>`，版本号取自 `packages/desktop/package.json`。
- electron-builder 默认建的是**草稿**。草稿对桌面端的「检查更新」不可见，所以要到 Releases 页面点 Publish，用户才收得到。
- 点 Publish 之前，核对这几个文件都在：
  - 两个 `.dmg`：arm64 和 x64。
  - 两个 `.zip`：macOS 原地更新要用。
  - `.exe` 和 `.AppImage`。
  - `latest-mac.yml`、`latest.yml`、`latest-linux.yml`：更新器读的就是这三个文件。
- 正文贴上 CHANGELOG 里这个版本的内容。
- 已经发布过的 Release，electron-builder 不会覆盖。要重发就提高版本号。

**npm**（Actions → Publish npm CLI → 勾选 `publish`）：

- 用 npm 的 trusted publishing 发布，工作流里没有 `NPM_TOKEN`。
- 发布前要在 npmjs.com 的包设置里，把 `xxzworker/badbot` 的 `publish-npm.yml` 加为 trusted publisher。
- 发布以后，把 README、官网和设置页里「npm 包发布以后」的说法改成正式说法。
