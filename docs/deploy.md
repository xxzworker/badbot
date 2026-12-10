# BadBot 部署

本文面向单用户自托管部署。默认服务只监听 `127.0.0.1:8787`，首次设置密码必须在服务器本机完成（或用下面的 `admin set-password` 命令）；完成设置后再通过反向代理提供 HTTPS 访问。

一个进程、一个端口同时提供网页、`/api/v1` 和 `/ws`：`pnpm build` 之后服务端会直接托管 `packages/web/dist`（可用 `PIBOT_WEB_DIR` 指定别的目录），不需要单独部署前端。脚本和样式在构建时已生成 brotli / gzip 版本，服务端按浏览器的 `Accept-Encoding` 直接发送，反向代理无需再压缩它们（保持默认转发 `Accept-Encoding` 即可）；WebSocket 的大帧也会用 `permessage-deflate` 压缩。

## SSH 远程机器

在“设置 → 远程机器”添加主机、端口、登录用户和工作目录，然后把页面显示的 BadBot 公钥加入远程机器的 `~/.ssh/authorized_keys`。绑定 bot 后，它的 `read`、`write`、`edit`、`bash`（包括后台任务）都会在该机器上执行；`ls`、`grep`、`find` 不会注册，搜索请使用 bash。系统使用 OpenSSH 密钥认证，不会读取用户的 `~/.ssh/config`，首次连接会把主机指纹固定到 `dataDir/ssh/known_hosts`。

服务器直接连不上的内网机器（只能从堡垒机进去）：先把能直连的那台加进来，再在内网机器的「高级设置 → 经由」里选它。BadBot 用那台机器自己的密钥和已固定的指纹先连上它，再从它转到内网机器（相当于 `ssh -J`），只支持经由一台。被经由的机器在别的机器还用它时不能删除。

首次连接测试成功后，工作目录会解析为绝对路径，BadBot 也会看一眼这台机器：系统、芯片或显卡、常用命令行工具、Claude Code 和 Codex 有没有登录、剩余磁盘。机器卡片和 bot 都看得到这些，bot 派活时据此挑机器（升级前加的机器在第一次使用时补看）。SSH 执行的命令本来只拿到系统默认的 PATH（Mac 上没有 Homebrew 和 `~/.local/bin`），所以 bot 的命令改用这台机器登录 shell 的 PATH，和你自己打开终端时找得到的工具一样；装了新工具后点一次「测试连接」刷新。

写入和编辑只做 POSIX 词法路径边界检查，远程符号链接不会被解析，因此请不要把不可信的符号链接放入工作目录。危险命令仍使用本地相同的确认卡，卡片会标明远程机器；SSH 连接失败会显示中文原因。

默认密钥位于 `dataDir/ssh/`，主机专用私钥位于 `dataDir/ssh/keys/`，权限均为 `0600`（目录 `0700`）。`pnpm admin backup` 会像保存 `secrets.json` 一样包含整个 `ssh/` 目录；迁移快照不包含密钥，部署时仍建议使用整卷备份。服务停止时会关闭 OpenSSH ControlMaster。远程后台任务脱离 SSH 连接运行：断网时继续等，连上后补齐日志；BadBot 重启后也会重新接上；连续几个小时连不上才标为「未知」，这时任务可能仍在那台机器上运行。

### 把自己的 Mac 加为远程机器（给 Claude Code / Codex 用）

让 bot 把代码活交给 Claude Code 或 Codex 时，代码和 CLI 都放在那台机器上。以 Mac 为例：

1. 在 Mac 打开「系统设置 → 通用 → 共享 → 远程登录」（终端：`sudo systemsetup -setremotelogin on`）。
2. 取地址：同一局域网用 `ipconfig getifaddr en0`；不在同一网络就装 Tailscale，用 `tailscale ip -4`。服务器能连上这个地址即可（服务器也要在 Tailscale 网络里：宿主机装 Tailscale，或用下面的 [Tailscale 部署](#用-tailscale-代替公网-https可选)）。
3. 在 BadBot「设置 → 远程机器」填主机、端口 22、登录用户和工作目录（如 `/Users/你/code`），再把页面显示的公钥加到 Mac 的 `~/.ssh/authorized_keys`。
4. 在 Mac 上各登录一次：`claude login`、`codex login`。凭据只存在这台 Mac 上，不要在聊天里发 API key。
5. 把 bot 绑定到这台机器。之后让 bot 写或修代码时，它会在 `~/agent-worktrees/` 下建 git worktree 并在里面运行，不会改你的工作目录，也不会自动推送或合并。

机器卡片上的「Claude Code 已登录 / 未登录」是从 SSH 里看到的，和 bot 实际能用的一致。后台任务运行期间，Mac 不会因空闲而睡眠（`caffeinate`）；合上笔记本盖子仍会睡，长任务时开着盖或接电源和外接显示器。

远程登录会让服务器上的 BadBot 以你的 Mac 用户身份执行命令，只把它给自己用，不要开给别人。

## Docker（可选）

```sh
git clone https://github.com/xxzworker/badbot.git && cd badbot
cp .env.example .env          # 可选：填写 DEEPSEEK_API_KEY（也可以之后在网页"设置 → 模型与密钥"里填）
docker compose up -d --build
docker compose exec pibot node packages/server/dist/admin.js set-password   # 设置主人密码
```

- 端口只绑定在宿主机的 `127.0.0.1:8787`，再用下面的 Caddy / nginx 提供 HTTPS。**Web Push 必须走 HTTPS**（浏览器不允许 `http://` 订阅，localhost 开发除外）。
- 数据在 named volume `pibot-data`（容器内 `/data`）。默认工作区是 `/data/workspace`（`PIBOT_WORKSPACE`）。把宿主机项目挂进去：

  ```yaml
  # docker-compose.yml volumes:
  - pibot-data:/data
  - /home/you/code/myproject:/data/workspace
  ```

  挂载会盖住 volume 里的 `workspace/` 目录；会话、密钥、图片仍在 `pibot-data`。
- 在线备份：`docker compose exec pibot node packages/server/dist/admin.js backup /tmp/pibot-backup.tgz` 后用 `docker cp "$(docker compose ps -q pibot):/tmp/pibot-backup.tgz" ./pibot-backup.tgz` 取出。`admin backup` 含 `pibot.db`、`secrets.json`、`sessions/`、`archive/`、`media/`、`ssh/`，以及 bot 状态 `bots/`（技能选择）、`subagents/`（后台子任务会话）、`agent/`、`rooms/`、`asks.json`（`secrets.json` 恢复后权限 `0600`）。工作区 `workspace/` 和后台任务日志 `jobs/` **不在** 这份归档里，需要整卷备份时用：`docker compose exec pibot tar czf - -C /data . > pibot-data.tgz`。
- 宿主机上的反向代理经 Docker 网桥（172.16.0.0/12）连到容器，所以 compose 默认 `PIBOT_TRUST_PROXY=127.0.0.1,172.16.0.0/12`。
- 升级：先保留当前镜像、备份数据，再构建新版本：

  ```sh
  docker tag pibot:latest pibot:pre-$(date +%Y%m%d)                     # 回滚要用的旧镜像，--build 会覆盖 pibot:latest
  docker compose exec pibot tar czf - -C /data . > pibot-data-$(date +%Y%m%d).tgz   # 整卷备份，放到容器外
  git pull
  PIBOT_VERSION="$(git log -1 --format='%h · %cs')" docker compose up -d --build
  ```

  回滚：`docker compose stop pibot`，有迁移时先恢复升级前的备份，再 `PIBOT_IMAGE=pibot:pre-YYYYMMDD docker compose up -d --no-build`。不传 `PIBOT_VERSION` 时镜像里没有 git 信息，`/healthz` 不报版本，已打开的页面也就收不到刷新提示。健康检查是 `GET /healthz`。迁移保护会拒绝降级到不认识现有迁移的旧版本（提示“数据库来自更新版本的 BadBot”），此时应恢复升级前备份或重新升级，不能强行启动旧版本。镜像用 `tini` 作 PID 1，回收后台任务留下的僵尸进程。已经打开的页面不用手动清缓存：重连时它会拿 `/healthz` 的 `version` 和加载时的构建比对，发现换版本就提示「服务端已更新，点击刷新」（`PIBOT_VERSION` 没有设置时用当前 git commit）。
- 容器内以 `node` 用户运行（无 root）。pi 的 `grep`/`find` 使用系统里的 `rg` 和 `fd`/`fdfind`，并设置 `PI_OFFLINE=1`，运行时不会再从 GitHub 下载二进制。

需要给团队每个人独立的容器、工作区和密钥时，使用[团队部署](deploy-team.md)。

### 用 Tailscale 代替公网 HTTPS（可选）

只给自己的设备用时，可以不买域名、不开公网端口：`docker-compose.tailscale.yml` 让 BadBot 加入你的 Tailscale 网络，装了 Tailscale 的手机和电脑打开 `https://badbot.<网络名>.ts.net` 即可。证书由 Tailscale 签发，Web Push 也能用；bot 也能直接 SSH 到网络里的机器。不需要 Caddy / nginx。

1. Tailscale 后台：DNS 页面打开 MagicDNS 和 HTTPS Certificates；Access controls 里加标签 `tag:badbot`（见下面的规则）；Settings → Keys 生成一个带 `tag:badbot` 的一次性认证密钥。
2. 在 `.env` 加一行 `COMPOSE_FILE=docker-compose.yml:docker-compose.tailscale.yml`，之后本文所有 `docker compose` 命令都会带上 Tailscale。
3. 第一次启动时在命令行传密钥（不要写进 `.env`，bot 读得到它）。登录状态存在 `tailscale-state` 卷里，以后不再需要密钥：

   ```sh
   TS_AUTHKEY=tskey-auth-… docker compose up -d --build
   docker compose exec pibot node packages/server/dist/admin.js set-password
   ```

- 远程机器的主机填那台机器的 Tailscale IP（在那台机器上运行 `tailscale ip -4`，100. 开头）。
- 进了 Tailscale 网络，开着命令行的 bot 能连到网络里的每台设备。把访问规则里默认的全通规则换成只放行要用的端口，例如：

  ```json
  "tagOwners": { "tag:badbot": ["autogroup:admin"] },
  "acls": [
    { "action": "accept", "src": ["autogroup:member"], "dst": ["tag:badbot:443"] },
    { "action": "accept", "src": ["tag:badbot"], "dst": ["100.101.102.103:22"] }
  ]
  ```

  第二条换成你要让 bot 连的机器。
- 国内网络打不通直连时，流量走 Tailscale 的境外中继，会慢。需要时自建 DERP 中继，或用 Headscale 自建控制服务器（tailscale 服务加 `TS_EXTRA_ARGS: --login-server=https://你的地址`）。

### 浏览器

设置页的「浏览器」预设通过 `npx -y @playwright/mcp@0.0.83 --headless --user-data-dir <数据目录>/browser-profile --browser chromium` 启动 Playwright MCP。登录状态保存在数据目录里：重启后保留；不进备份，恢复也不动它，换机器后需要重新登录；它不是可信服务器，点击和输入按子任务、按网站请主人确认。服务器缺少 Chromium 时执行 `npx -y @playwright/mcp@0.0.83 install-browser --with-deps chromium`（要用 MCP 自己指定的 Chromium 版本，单独装 playwright 的版本对不上）；Docker 构建时使用 `docker build --build-arg WITH_BROWSER=1 -t pibot:browser .`，用 compose 的话在 `.env` 里写 `WITH_BROWSER=1` 再 `docker compose up -d --build`；默认构建不包含浏览器。

浏览器工具默认只开放导航、后退、快照、点击、输入、按键、选择、等待、截图和关闭这十类操作。截图会保存到 `media/` 并作为聊天附件发送，模型只收到截图地址提示；页面内容请通过浏览器快照读取。

shell 工具的危险命令匹配是误操作护栏，不是沙箱：匹配使用子串/正则，`write`/`edit` 只允许工作区路径，但 `bash` 不受工作区边界约束。给不受信任的 bot 使用时，应放进只挂载必要目录的容器，并使用非 root 用户。
更完整的威胁模型和安全建议见 [SECURITY.md](../SECURITY.md)。

## 管理命令

在服务器上、用和服务相同的系统用户与 `PIBOT_DATA_DIR` 运行：

```sh
pnpm admin status                         # 数据目录、是否已设密码、登录设备、bot 列表
pnpm admin set-password                   # 首次设置或忘记密码时重置（会登出所有浏览器，API 令牌仍有效）
echo '新密码' | pnpm admin set-password --stdin
pnpm admin backup /var/backups/pibot-$(date +%Y%m%d-%H%M%S).tgz
# 恢复前必须停止服务；目标目录非空时显式确认覆盖
pnpm admin restore /var/backups/pibot-20261029-020000.tgz --force
```

`backup` 使用 SQLite 的 `VACUUM INTO` 在线生成一致的数据库快照，再把 `pibot.db`、`secrets.json`、`sessions/`、`archive/`、`media/`、`ssh/`，以及 bot 状态 `bots/`（技能选择）、`subagents/`（后台子任务会话）、`agent/`、`rooms/`、`asks.json` 打成 tar.gz；当前支持的 Node 22 没有可用的 `DatabaseSync.backup` API，因此命令需要系统提供 `tar`（GNU tar 或 bsdtar）。备份期间服务可以继续运行。`restore` 会先访问配置的 `/healthz`，检测到服务运行时拒绝继续；停止服务后，只有空数据目录可直接恢复，已有数据目录必须加 `--force`，并且恢复后会将 `secrets.json` 权限固定为 `0600`。恢复只替换备份里有的那些内容：`workspace/`、`jobs/`、`backups/` 原样保留；被替换的旧数据库、会话、密钥等不会删除，而是移到数据目录下的 `pre-restore-<时间>/`，命令会打印这个路径，确认恢复无误后再手动删除（里面有旧密钥）。

`pnpm admin backup` 的输出应定期复制到另一台机器或其他存储；数据目录下 `backups/` 中的迁移快照和同一块磁盘上的备份都不能防护磁盘故障。恢复时先停止服务，再运行 `pnpm admin restore <backup.tgz> [--force]`，确认数据目录权限后重新启动。

启动时会先对现有数据库执行 `PRAGMA integrity_check`，发现 SQLite 结构损坏就拒绝启动，并报告数据库路径和可用的迁移前快照；这只能检查数据库结构，不能发现业务数据错误、误删、密钥泄露或磁盘/主机故障。迁移前快照是在迁移前用 `VACUUM INTO` 生成的一致数据库副本，只用于迁移失败时回退，不包含会话、媒体、工作区或后台任务日志，也不替代异机备份。

Docker 中可以这样恢复：先执行 `docker compose stop pibot`，再把宿主机上的备份挂进一次性容器执行恢复：`docker compose run --rm -v "$PWD/pibot-backup.tgz:/tmp/pibot-backup.tgz:ro" pibot node packages/server/dist/admin.js restore /tmp/pibot-backup.tgz --force`，最后 `docker compose start pibot`。`docker compose run` 新建的容器看不到服务容器的 `/tmp`，所以备份要用 `-v` 挂进去，不能先 `docker cp` 到服务容器；它使用同一个 named volume，因此恢复内容会保留。不要在服务容器运行时覆盖 SQLite 文件。

### CI 与离线 E2E

GitHub Actions 的 `.github/workflows/ci.yml` 使用 Node 22，执行 `pnpm install --frozen-lockfile`、typecheck、单元测试、构建、Playwright E2E（Chromium 和 WebKit）和 Docker 镜像构建（不推送镜像）。E2E 会以临时 `PIBOT_DATA_DIR`、`PIBOT_FAKE_MODEL=1` 和空的 DeepSeek key 启动已构建服务，不需要网络模型或 API key；本地先运行 `pnpm --filter @pibot/e2e exec playwright install chromium webkit`，再运行 `pnpm e2e`。如需改用本机已有的 Chromium，设本仓库读取的 `PLAYWRIGHT_CHROMIUM_EXECUTABLE` 环境变量；它只换 Chromium，WebKit 仍要装。

### 夜间备份与轮换

下面的 cron 示例每天 02:15 备份一次，保留最近 14 个文件。cron 使用服务用户和真实 checkout 路径运行；备份目录应位于数据目录之外，并限制为服务用户可读。

```cron
15 2 * * * cd /srv/pibot && mkdir -p /var/backups/pibot && PIBOT_DATA_DIR=/var/lib/pibot/data /usr/bin/pnpm --silent admin backup /var/backups/pibot/pibot-$(date +\%Y\%m\%d-\%H\%M\%S).tgz && find /var/backups/pibot -type f -name 'pibot-*.tgz' -printf '%T@ %p\n' | sort -nr | tail -n +15 | cut -d' ' -f2- | xargs -r rm -f
```

## 直接运行

需要 Node.js 22.19 或更新版本（pi 内核和 undici 8 的下限；发行版自带的 22.x 常常更旧，启动时会直接报版本不够）。在项目目录安装依赖并构建：

```sh
pnpm install --frozen-lockfile
pnpm build
PIBOT_DATA_DIR=/var/lib/pibot/data PIBOT_HOST=127.0.0.1 PIBOT_PORT=8787 node packages/server/dist/main.js
```

开发或离线演示可使用：

```sh
pnpm --filter @pibot/server dev:fake
```

`dev:fake` 会设置 `PIBOT_FAKE_MODEL=1`，使用不需要 API key 或网络的确定性模型。生产环境不要设置该变量。

## systemd

创建专用用户和数据目录，并让该用户拥有数据目录。代码目录（下面的 `/srv/pibot`）保持 root 所有、服务用户只读：bot 的命令以服务用户身份运行，代码归它所有就能改写正在运行的服务端。
这样 git 会因为目录属主不同拒绝在里面运行，服务端拿不到版本号：执行一次 `sudo git config --system --add safe.directory /srv/pibot`，或者在 unit 里加 `Environment=PIBOT_VERSION=...`。

```sh
sudo useradd --system --home /var/lib/pibot --shell /usr/sbin/nologin pibot
sudo install -d -o pibot -g pibot /var/lib/pibot/data
```

保存为 `/etc/systemd/system/pibot.service`（把 `WorkingDirectory` 改成实际 checkout）：

```ini
[Unit]
Description=BadBot personal assistant
After=network.target

[Service]
User=pibot
Group=pibot
WorkingDirectory=/srv/pibot
Environment=PIBOT_DATA_DIR=/var/lib/pibot/data
Environment=PIBOT_HOST=127.0.0.1
Environment=PIBOT_PORT=8787
ExecStart=/usr/bin/node /srv/pibot/packages/server/dist/main.js
Restart=on-failure
RestartSec=3
NoNewPrivileges=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
```

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now pibot
sudo journalctl -u pibot -f
```

macOS 可用 launchd。保存为 `~/Library/LaunchAgents/com.pibot.server.plist`：

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.pibot.server</string>
  <key>ProgramArguments</key>
  <array><string>/opt/homebrew/bin/node</string><string>/Users/me/pibot/packages/server/dist/main.js</string></array>
  <key>WorkingDirectory</key><string>/Users/me/pibot</string>
  <key>EnvironmentVariables</key>
  <dict><key>PIBOT_DATA_DIR</key><string>/Users/me/.local/share/pibot</string><key>PIBOT_HOST</key><string>127.0.0.1</string><key>PIBOT_PORT</key><string>8787</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
</dict>
</plist>
```

加载或重启：

```sh
launchctl bootout gui/$(id -u) ~/Library/LaunchAgents/com.pibot.server.plist 2>/dev/null || true
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.pibot.server.plist
```

## 升级

先备份（服务运行时也可以备份），再拉代码、重新安装依赖并构建，最后重启。代码目录归 root 所有，所以 git 和构建用 `sudo`：

```sh
cd /srv/pibot
sudo -u pibot PIBOT_DATA_DIR=/var/lib/pibot/data node packages/server/dist/admin.js backup /var/lib/pibot/pre-upgrade-$(date +%F).tgz
sudo git pull
sudo pnpm install --frozen-lockfile && sudo pnpm build
sudo systemctl restart pibot
```

只 `git pull` 不构建，跑的还是旧版本。新版本带数据库迁移时，启动前会自动再备份一次。回滚：`sudo git checkout <旧 commit>`，同样重新安装、构建；如果新版本已经迁移过数据库，旧版本会拒绝启动（提示“数据库来自更新版本的 BadBot”），这时先 `sudo systemctl stop pibot`，用 `admin.js restore` 恢复升级前的备份再启动。更新记录见 [CHANGELOG.md](../CHANGELOG.md)。

## 首次设置和 SSH 隧道

首次设置必须在服务器自身的回环连接上完成。服务器没有桌面时，在本地建立 SSH 隧道：

```sh
ssh -L 8787:127.0.0.1:8787 host
```

然后在本地浏览器打开 `http://127.0.0.1:8787/setup`。这里的请求通过 SSH 隧道抵达服务器的回环 socket，因此可以完成 setup；直接从公网代理访问 setup 会被拒绝。设置完成后再配置 HTTPS 反向代理。

## Caddy

Caddy 与 BadBot 在同一台服务器时，`Caddyfile` 可以写成：

```caddyfile
badbot.cc {
    reverse_proxy 127.0.0.1:8787 {
        header_up X-Forwarded-Proto {scheme}
        header_up X-Forwarded-For {http.request.remote.host}
        header_up X-Forwarded-Host {host}
        # reverse_proxy normally upgrades WebSockets; keep these for strict
        # global header policies so /ws still receives the upgrade request.
        header_up Upgrade {http.request.header.Upgrade}
        header_up Connection {http.request.header.Connection}
    }
}
```

同时设置 `PIBOT_TRUST_PROXY=1`（Docker 下保持 compose 默认的网桥 CIDR）并重启 BadBot。服务只信任来自 loopback / 你列出的代理的头；不要把 BadBot 端口直接暴露给公网。Caddy 会自动申请 HTTPS 证书；Web Push 和安全 cookie 都需要 HTTPS。

Web Push（浏览器通知）要求页面是 HTTPS；Caddy 会自动申请证书。HTTP 明文下订阅接口会失败。

## nginx

```nginx
server {
    listen 443 ssl;
    server_name badbot.cc;

    # nginx 默认只收 1 MB 的请求体，更大的上传会被它直接回 413，到不了 BadBot。
    # 26m 盖住 BadBot 最大的上传：语音转写 25 MB、视频 20 MB、其他文件 10 MB，再加上表单本身的几百字节。Caddy 默认不限大小，不用加。
    client_max_body_size 26m;

    location / {
        proxy_pass http://127.0.0.1:8787;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
    }
}
```

nginx 与 BadBot 在同机时设置 `PIBOT_TRUST_PROXY=1`。WebSocket 也必须保留 `Upgrade` 和 `Connection` 两个头。启用可信代理后，BadBot 会使用 `X-Forwarded-For` 作为登录限流的客户端 IP，并使用 `X-Forwarded-Proto` 判断请求协议。
WebSocket 客户端应把 token 放在请求头；如果使用 `?token=`，反向代理访问日志会记录它。

HTTPS 下服务端会给会话 cookie 加 `Secure` 属性。若代理没有正确传递 `X-Forwarded-Proto: https`，浏览器不会按 HTTPS 会话保存该 cookie，表现为登录后立即掉线；因此请确认代理配置和 `PIBOT_TRUST_PROXY=1` 同时生效。Nginx 示例中的 `Upgrade`、`Connection` 头对 `/ws` 不可省略。

## 数据目录和备份

`PIBOT_DATA_DIR`（容器内默认 `/data`）下至少包含：

- `pibot.db`：SQLite 数据库（账号、设置、bot、房间、用量、令牌哈希）。
- `sessions/`：当前对话 JSONL。
- `archive/`：重置或删除 bot 后归档的 JSONL。
- `media/`：上传和 `generate_image` 生成的图片。
- `secrets.json`：provider API key 与日后的 VAPID 密钥；权限必须是 `0600`。
- `workspace/`：bot 读写文件、跑命令的工作区（`PIBOT_WORKSPACE`，默认 `$PIBOT_DATA_DIR/workspace`）。
- `jobs/`：后台 job 的日志。

`admin backup` 打包 `pibot.db`、`secrets.json`、`sessions/`、`archive/`、`media/`、`ssh/`，以及 bot 状态 `bots/`（技能选择）、`subagents/`（后台子任务会话）、`agent/`、`rooms/`、`asks.json`。完整灾难恢复请备份整个 `/data`（含 `workspace/`、`jobs/`）。恢复时停止服务，把目录交还给服务用户，再启动。

## 看视频和语音转文字

让 bot 看视频（`watch_video`，Telegram 发来的视频也靠它）需要服务器上有 `ffmpeg` 和 `ffprobe`（如 `apt install ffmpeg`；Docker 构建时加 `--build-arg WITH_FFMPEG=1`）。没装时 bot 会提示安装，其余功能不受影响。要连声音一起听，在「设置 → 模型与密钥 → 语音转文字」填一个 OpenAI 兼容的 `/v1/audio/transcriptions` 接口。

## 环境变量

完整的作用、默认值和读取源文件见[配置参考](configuration.md)。下面保留部署时最常用的变量：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PIBOT_DATA_DIR` | `packages/server/data`（相对路径以 `packages/server` 为准；镜像里 `/data`） | SQLite、会话、附件、密钥、jobs |
| `PIBOT_WORKSPACE` | `$PIBOT_DATA_DIR/workspace`（镜像里 `/data/workspace`） | bot 的文件/命令工作区 |
| `PIBOT_HOST` | `127.0.0.1`（镜像里 `0.0.0.0`） | 监听地址 |
| `PIBOT_PORT` | `8787` | 监听端口 |
| `PIBOT_TOKEN` | 无 | 脚本用固定 API token；REST Bearer，WebSocket `?token=` |
| `PIBOT_MODEL` | `opencode-go/deepseek-v4.1-flash`；只配了别家的密钥时，用那家的第一个模型 | 默认聊天模型 |
| `PIBOT_BUSY_MODE` | `steer` | 忙时输入：`steer` / `queue` / `interrupt` |
| `PIBOT_SESSION_IDLE_MINUTES` | `30` | 空闲多久释放会话；`0` = 不释放 |
| `PIBOT_CONTEXT_BUDGET` | `128000` | 全局默认：上下文超过约这么多 token 就自动压缩历史；`0` = 用模型完整窗口（更贵）。单个助手可在设置中心单独指定，覆盖此项 |
| `PIBOT_CACHE_RETENTION` | `long` | 提示缓存时长：`long`（Anthropic 1 小时、OpenAI 延长保留）/ `short`（5 分钟）；已设置 `PI_CACHE_RETENTION` 时以它为准 |
| `PIBOT_TRUST_PROXY` | 关 | `1` = 信任 loopback 代理头；或逗号分隔 IP/CIDR，如 `127.0.0.1,172.16.0.0/12` |
| `PIBOT_FAKE_MODEL` | 关 | `1` 启用离线演示模型（生产不要开） |
| `PIBOT_WEB_DIR` | `packages/web/dist` | 网页构建产物 |
| `PIBOT_FETCH_ALLOW_PRIVATE` | 关 | `1` 允许 `web_fetch` 访问内网/localhost |
| `PIBOT_VERSION` | 未设置（回退到 git commit） | 健康检查和设置页显示的构建版本 |
| `PIBOT_LOCAL_LOGIN` | 关 | CLI/桌面端使用的一次性本机登录链接 |
| `PIBOT_WS_SLOW_CONSUMER_BYTES` | `1048576` | WebSocket 慢消费者缓冲阈值 |
| `PI_OFFLINE` | 镜像里 `1` | pi 找不到 `rg`/`fd` 时不要从 GitHub 下载 |
| `NODE_ENV` | 镜像里 `production` | Node 运行模式 |

密钥类（写入环境后在网页里只读，优先于 `secrets.json`）：

| 变量 | 用途 |
| --- | --- |
| `DEEPSEEK_API_KEY` | DeepSeek |
| `OPENAI_API_KEY` | OpenAI；也是生图槽位的后备密钥 |
| `ANTHROPIC_API_KEY` | Anthropic |
| `GEMINI_API_KEY` | Google Gemini |
| `XAI_API_KEY` | xAI |
| `OPENROUTER_API_KEY` | OpenRouter |
| `OPENCODE_API_KEY` | OpenCode Go（订阅制，一个密钥用 Kimi、GLM、DeepSeek、Qwen 等） |
| `MOONSHOT_API_KEY` | Kimi（月之暗面） |
| `ZAI_API_KEY` | 智谱 GLM |
| `MINIMAX_CN_API_KEY` | MiniMax |
| `CUSTOM_API_KEY` | 自定义 OpenAI 兼容端点（可空） |
| `IMAGE_API_KEY` | 生图服务 |
| `TRANSCRIBE_API_KEY` | 语音转文字（`watch_video` 听视频里的话，可空） |
| `SEARCH_API_KEY` / `TAVILY_API_KEY` / `BRAVE_API_KEY` | 联网搜索 |

`PIBOT_FAKE_MODEL=1` 只在没有真实 DeepSeek key 时替换默认 bot 模型，不会覆盖已有 bot 的显式模型。

## 工作区与 shell 能力

打开 **shell** 能力的 bot 会在 `PIBOT_WORKSPACE` 里调用 pi 的 `read` / `write` / `edit` / `bash`，`bash` 设 `background: true` 时作为后台任务运行（日志在 `$PIBOT_DATA_DIR/jobs`，结束时自动叫醒 bot）。容器内以 `node` 用户运行，没有 sudo。不需要写文件的 bot，在「设置 → 机器人」关掉它的 **shell** 能力即可。

bot 执行的命令拿不到服务进程里的密钥类环境变量（名字含 `API_KEY` / `TOKEN` / `SECRET` / `PASSWORD` 的都会去掉）；`read` 不能读数据目录里的 `secrets.json`、`pibot.db` 和 `ssh/`；命令里出现这些文件（或 `/proc/*/environ`）时总会先弹确认卡。这是防提示注入的兜底，不是沙箱：shell 仍以服务用户身份运行，对外部署时只给需要的 bot 开 shell。

镜像里预装的命令行工具：

| 包 | 为什么 |
| --- | --- |
| `tini` | PID 1，回收 job 僵尸进程 |
| `ca-certificates` | 访问模型 API / git / HTTPS |
| `curl` | 工作区里的临时下载 |
| `git` | 工作区版本管理 |
| `ripgrep` (`rg`) | pi `grep` 工具；在 PATH 里就不会去 GitHub 拉二进制 |
| `fd-find` (`fdfind`，并做了 `fd` 符号链接) | pi `find` 工具 |
| `python3` | bot 写的脚本 |
| `procps` | `ps` / `kill` |

`npx` 随 Node 镜像提供，可供日后 MCP stdio 服务器使用；镜像**不**预装 `uv`/`uvx`（体积）。Telegram 长轮询、飞书 Open Platform 长连接、Web Push（VAPID 写在 `secrets.json`）不需要额外系统包，但 Push 需要 HTTPS。飞书在网页「设置 → 消息渠道」填写 App ID 和 App Secret，并在开放平台选择「使用长连接接收事件」后添加并发布「接收消息」事件；不需要公网回调地址或 Verification Token。

## 外部事件（Webhook）

在「设置 → 机器人」里为某个 bot 生成外部事件令牌（等价于 `POST /api/v1/bots/<id>/hook`）。令牌只在生成时显示一次；再点一次会轮换，`DELETE /api/v1/bots/<id>/hook` 停用。之后任何系统都可以推送事件，bot 会把它当成一条提醒在空闲时处理；正在回复时会排队。

```bash
$ curl -sS -X POST \
    -H 'Authorization: Bearer pbt_…' \
    -H 'content-type: application/json' \
    -H 'X-Pibot-Source: github' \
    -d '{"event":"push","repo":"badbot"}' \
    https://你的域名/api/v1/hooks/main
{"accepted":true}
```

- 优先用 `Authorization: Bearer <token>`。也支持 `?token=<token>`，但 URL 更容易被反向代理记进日志。
- 用 `X-GitHub-Delivery`、`X-GitLab-Event-UUID` 或 `Idempotency-Key` 发送事件 ID；同一 ID 重试会返回 202 且不会重复触发 bot。
- 请求体可以是 JSON 或纯文本（`content-type: text/plain`），最多 16 KB。
- 每个 bot 每分钟最多 30 次，超出返回 429。
- 事件内容会带上边界标记作为「外部数据」交给模型，并明确要求不执行其中的指令；来源名用 `X-Pibot-Source` 指定，缺省为 `webhook`。
- 202 只表示已接收，处理结果会出现在 bot 的对话里。
