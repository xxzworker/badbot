# BadBot 桌面应用

桌面应用只是 BadBot 网页界面的一个窗口，提供两种运行方式：

- **在本机运行**：桌面应用会在本机启动 BadBot 服务，数据和机器人进程都留在这台电脑上。电脑睡眠或关机时，本地机器人会暂停；需要一直在线时，应部署到服务器，再用 `pnpm admin backup/restore` 搬迁数据。
- **连接到我的服务器**：桌面应用连接到已有的 BadBot HTTPS 地址，登录和数据仍由服务器处理。仅在本机或可信局域网连接时允许使用 HTTP。

窗口行为参照 Telegram 桌面版：关闭窗口留在托盘，窗口不在前台时新消息发系统通知、托盘和 Dock 显示未读数，静音的助手不通知，点通知直接打开那个对话；⌘/Ctrl 加 `+` `-` `0` 缩放并记住，窗口位置和大小也会记住。开机自启、启动时最小化、关闭时留在托盘和桌面通知都在应用内的「设置 → 通用」（⌘,）。

对话列表也照 Telegram：每个对话的未读数（Dock 和托盘显示总数），没发出去的消息以「草稿：」留在列表里，右键可标为已读、开关通知；打开对话总是停在最新一条，有未读时上面有一条「新消息」分隔线。键盘：`Ctrl+Tab` / `⌥↑` `⌥↓` 切换对话，在任意处直接打字就进输入框，`Esc` 离开输入框，`⌘K` 搜索。电脑睡醒或网络切换后会立即检查连接，断了马上重连并补上漏掉的消息。macOS 上没有标题栏，红绿灯直接浮在界面上，菜单栏图标随系统明暗变色。

本机模式的数据目录是 Electron 的 `userData/data`，日志在 `userData/logs/server.log`。可以从托盘菜单的「打开数据目录」进入；不同系统的 `userData` 路径由 Electron 决定。

## 开发

先安装依赖，然后运行：

```sh
pnpm install
pnpm desktop
```

`pnpm --filter @pibot/desktop dev` 会使用仓库中构建好的 server 和 web；可以设置 `PIBOT_FAKE_MODEL=1` 来进行离线演示。打包命令为：

```sh
pnpm --filter @pibot/desktop dist
```

打包会先用 `pnpm deploy --prod`（扁平的 node_modules）准备服务器运行时；electron-builder 不会经 `extraResources` 复制 node_modules，所以由 `after-pack.cjs` 放进安装包。然后生成 macOS dmg（arm64 和 x64）、Windows NSIS 安装包及 Linux AppImage。当前安装包未签名；签名和 notarization 配置保留为关闭状态，发布前需补上证书配置。未签名的 macOS 版第一次打开会被拦下：在「访达」里右键 → 打开，或运行 `xattr -dr com.apple.quarantine /Applications/BadBot.app`；Windows 上在 SmartScreen 里点「仍要运行」。

桌面包固定使用 Electron `45.2.3`（官方版本清单标注内置 Node `24.22.2`），并在构建环境中验证当前 Node 的 `node:sqlite` 可直接加载，无需运行参数；Electron 的 Node 版本必须与 server 所需的 Node 能力保持一致。

## 更新

托盘和应用菜单里有「检查更新」，启动后也会自动查一次 GitHub Releases 上的最新版本。Windows 和 Linux（AppImage）版下载后点「重启并更新」即可原地升级。macOS 只有带 Developer ID 签名的版本才能原地升级；未签名的版本发现新版本时，菜单变成「下载新版本」，点开是对应的 Releases 页面，下载 dmg 覆盖安装即可，数据不受影响。
