# Android App

BadBot Android App 是一个很薄的原生 WebView 壳，打开你自己的 BadBot 服务器，不改写网页界面。它不依赖 Google Play 服务或 FCM，适合没有 Google 服务的 Android 手机。

## 安装和首次连接

从 GitHub Releases 下载 APK，或从源码构建后侧载。系统提示时允许本次安装来源的“安装未知应用”。第一次打开输入服务器地址并点“连接”。服务器地址必须是 HTTPS；本机或局域网地址可以使用 HTTP。应用会先请求 `/healthz` 确认服务可用，然后记住地址。

之后启动会直接打开服务器。要换服务器，在「设置 → 通用 → 服务器」点「更换」。第一次连上时会请求通知权限。服务器不可达时，页面会提供“重试”和“更换服务器”。同源页面留在应用内，外部链接交给系统浏览器；文件选择、下载、语音输入和 Android 通知由原生壳处理。

## 已知限制

- 开启「设置 → 通用 → 后台接收消息」后，应用会用前台服务保持 WebView 连接，并在通知栏常驻「正在接收消息」；关闭开关即可停止。
- 小米：在「自启动管理」允许 BadBot 自启动，并将电池策略设为「无限制」。
- 华为：在「应用启动管理」允许 BadBot 自启动、后台活动和关联启动。
- OPPO：在「自启动管理」允许 BadBot 自启动，并在电池设置中允许后台运行。
- vivo：在「后台耗电管理」允许 BadBot 高耗电运行，并开启自启动。
- 不同国产 ROM 对通知权限和桌面角标的支持不同，需要在系统设置中允许通知。

## 从源码构建

在仓库根目录执行：

```sh
pnpm install
pnpm android:build
```

Debug APK 位于 `packages/android/app/build/outputs/apk/debug/app-debug.apk`。本地构建需要 JDK 21、Android SDK、`platforms;android-35` 和对应 build-tools；CI 会自动安装这些工具。版本号跟桌面版一致（`packages/desktop/package.json`）。

## 发布

在 GitHub Actions 里手动运行「Android release」。发布版必须用固定的签名密钥：换了密钥的 APK 无法覆盖安装已有的 App。先生成一次密钥并妥善备份：

```sh
keytool -genkeypair -v -keystore badbot-release.jks -alias badbot -keyalg RSA -keysize 4096 -validity 36500
```

然后在仓库 Secrets 里设置 `ANDROID_KEYSTORE_BASE64`（`base64 -i badbot-release.jks` 的输出）、`ANDROID_KEYSTORE_PASSWORD`、`ANDROID_KEY_ALIAS` 和 `ANDROID_KEY_PASSWORD`。勾选 publish 时，签名的 `BadBot-<版本>.apk` 会上传到同版本（`v<版本>`）的 Release；没有配置密钥时只出 debug 包，不会发布。
