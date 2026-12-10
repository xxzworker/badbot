import { useEffect, useRef, useState } from "react";
import {
  ArrowUpRight,
  BellRing,
  Check,
  Copy,
  Database,
  Download,
  Eye,
  Server,
  ShieldCheck,
  Smartphone,
  Terminal,
  Users,
  Webhook,
  type LucideIcon,
} from "lucide-react";

type Theme = "light" | "dark";
type UiStyle = "modern" | "classic";
type LogKind = "routine" | "tool" | "bot" | "you";

const REPO = "https://github.com/xxzworker/badbot";
const DOCS = `${REPO}/blob/main/docs/deploy.md`;
const RELEASES = `${REPO}/releases`;
const LICENSE_URL = `${REPO}/blob/main/LICENSE`;
const PI = "https://github.com/earendil-works/pi";

const UI_STYLES: ReadonlyArray<{ key: UiStyle; label: string }> = [
  { key: "modern", label: "现代界面" },
  { key: "classic", label: "经典界面" },
];

const DOWNLOADS: ReadonlyArray<{ os: string; arch: string; file: string }> = [
  { os: "macOS", arch: "Apple 芯片", file: ".dmg" },
  { os: "macOS", arch: "Intel", file: ".dmg" },
  { os: "Windows", arch: "安装包", file: ".exe" },
  { os: "Linux", arch: "通用包", file: ".AppImage" },
];

type Advantage = {
  icon: LucideIcon;
  title: string;
  body: string;
};

const ADVANTAGES: ReadonlyArray<Advantage> = [
  {
    icon: BellRing,
    title: "一直开着",
    body: "装在服务器上，你的电脑关了它还在。定时任务（一次、每天、工作日）到点自己醒来，免打扰时段自动顺延，没变化就不吵你。",
  },
  {
    icon: Smartphone,
    title: "哪儿都能找它",
    body: "网页、手机（添加到主屏幕，有推送，iPhone 和 Android 都行）、Telegram（含语音）、飞书（文字）、桌面 App。找的都是同一个 bot、同一份记忆。",
  },
  {
    icon: Webhook,
    title: "接外部事件",
    body: "监控、CI、家里的自动化发一个 HTTP 请求，就能叫醒它干活。",
  },
  {
    icon: Server,
    title: "SSH 到你的机器",
    body: "填一次密码装好公钥，之后它直接在那台机器上读写文件、跑命令、跑后台任务。写代码的活交给那台机器上的 Claude Code 或 Codex。",
  },
  {
    icon: ShieldCheck,
    title: "危险的事先问你",
    body: "rm -rf、sudo、git push 这类命令先弹卡片，你点头才跑；网页密码直接填进页面，不经过模型；遇到登录、验证码、付款，浏览器画面交给你。审批是护栏，不是沙箱：要隔离就用 Docker。",
  },
  {
    icon: Database,
    title: "模型和钱都是你的",
    body: "DeepSeek、Kimi、智谱、通义、OpenAI、Claude、Gemini、OpenRouter，或任意 OpenAI 兼容接口和本地模型。每个 bot 可以用不同模型，主模型挂了自动切备用。没有订阅，钱只花在你自己的 key 上。",
  },
  {
    icon: Eye,
    title: "聊天里只放结果",
    body: "工具步骤默认折叠。想看它在干什么，头像状态、当前动作和计划清单都在。",
  },
  {
    icon: Users,
    title: "几个 bot 拉个群",
    body: "被 @ 的必须回，没 @ 的自己决定要不要说。bot 之间接力有上限，到了就停下等你。",
  },
];

const MORNING: ReadonlyArray<{ t: string; kind: LogKind; tag: string; text: string }> = [
  { t: "21:40", kind: "you", tag: "你 →", text: "以后每天早上 8 点帮我看一眼服务器磁盘，超过 80% 再告诉我" },
  { t: "21:40", kind: "routine", tag: "routine", text: "update_routine  每天 08:00 · 检查磁盘" },
  { t: "08:00", kind: "routine", tag: "routine", text: "到点，醒来" },
  { t: "08:00", kind: "tool", tag: "prod-1", text: "df -h / /data   → 54%  83%" },
  { t: "08:00", kind: "tool", tag: "prod-1", text: "du -sh /data/logs/*   → 三个月前的旧日志 12G" },
  { t: "08:00", kind: "bot", tag: "→ 你", text: "/data 用到了 83%，主要是 logs/ 里的旧日志，一共 12 GB。要我压缩归档吗？" },
  { t: "08:12", kind: "you", tag: "你 →", text: "压缩吧，留最近一个月的就行" },
  { t: "08:12", kind: "tool", tag: "prod-1", text: "tar czf /data/archive/logs-2026Q1.tar.gz …" },
  { t: "08:13", kind: "bot", tag: "→ 你", text: "好了，/data 降到 61%。最近一个月的都还在原处，记录发你了。" },
];

const NOT_BUILT: readonly string[] = [
  "界面只有中文。",
  "一个实例只有一个主人，不做多用户。团队可以一人一个实例。",
  "审批靠识别命令，不是沙箱。刻意绕过的命令拦不住，要隔离就用 Docker。",
  "没有原生手机 App，手机用网页。",
  "飞书只能收发文字。",
  "没有托管服务、账号注册和统计上报。它只连你配置的模型和机器（桌面 App 会检查 GitHub 上的新版本）。",
];

function useTheme(): [Theme, () => void] {
  const [theme, setTheme] = useState<Theme>(() =>
    document.documentElement.dataset.theme === "dark" ? "dark" : "light",
  );
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);
  const toggle = (): void => {
    const next: Theme = theme === "dark" ? "light" : "dark";
    try {
      localStorage.setItem("theme", next);
    } catch {
      // Private mode: theme choice is kept in memory only.
    }
    setTheme(next);
  };
  return [theme, toggle];
}

function asset(name: string): string {
  return `${import.meta.env.BASE_URL}${name}`;
}

type Slide = {
  src: string;
  alt: string;
  label: string;
};

function themeSlides(kind: "chat" | "group" | "phone", theme: Theme, alts: Record<UiStyle, string>): Slide[] {
  return UI_STYLES.map((u) => ({
    src: asset(`${kind}-${u.key}-${theme}.jpg`),
    alt: alts[u.key],
    label: u.label,
  }));
}

function CopyButton(props: { text: string }): JSX.Element {
  const [copied, setCopied] = useState(false);
  const copy = (): void => {
    void navigator.clipboard.writeText(props.text).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    });
  };
  return (
    <button
      type="button"
      className="copy"
      onClick={copy}
      aria-label={copied ? "已复制命令" : "复制命令"}
      title={copied ? "已复制" : "复制"}
    >
      {copied ? <Check size={15} aria-hidden="true" /> : <Copy size={15} aria-hidden="true" />}
    </button>
  );
}

/** Shell command block: `# ` lines render as comments; only commands are copied. */
function Shell(props: { lines: readonly string[] }): JSX.Element {
  const commands = props.lines.filter((l) => !l.startsWith("#")).join("\n");
  return (
    <div className="shell">
      <pre>
        <code>
          {props.lines.map((line, i) =>
            line.startsWith("#") ? (
              <span key={i} className="c">
                {line}
                {"\n"}
              </span>
            ) : (
              <span key={i}>
                <span className="p">$ </span>
                {line}
                {"\n"}
              </span>
            ),
          )}
        </code>
      </pre>
      <CopyButton text={commands} />
    </div>
  );
}

const CAROUSEL_MS = 4500;

function ShotCarousel(props: {
  slides: ReadonlyArray<Slide>;
  variant: "shot" | "phone";
  width: number;
  height: number;
  eager?: boolean;
  label: string;
}): JSX.Element {
  const n = props.slides.length;
  const [index, setIndex] = useState(0);
  const hovering = useRef(false);
  const slide = props.slides[index] ?? props.slides[0];

  const go = (dir: number): void => {
    if (n < 2) return;
    setIndex((i) => (i + dir + n) % n);
  };

  useEffect(() => {
    if (n < 2) return;
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    if (media.matches) return;
    const tick = (): void => {
      if (hovering.current || document.hidden || media.matches) return;
      setIndex((i) => (i + 1) % n);
    };
    const id = window.setInterval(tick, CAROUSEL_MS);
    return () => window.clearInterval(id);
  }, [n, index]);

  if (slide === undefined) return <></>;

  return (
    <div
      className={props.variant === "phone" ? "carousel is-phone" : "carousel"}
      role="region"
      aria-roledescription="carousel"
      aria-label={props.label}
      onPointerEnter={() => {
        hovering.current = true;
      }}
      onPointerLeave={() => {
        hovering.current = false;
      }}
    >
      <div className="carousel-stage">
        {n > 1 ? (
          <button type="button" className="carousel-nav prev" aria-label="上一张" onClick={() => go(-1)}>
            ‹
          </button>
        ) : null}
        <div className="carousel-frame">
          {props.slides.map((s, i) => {
            const active = i === index;
            const img = (
              <img
                src={s.src}
                alt={s.alt}
                width={props.width}
                height={props.height}
                loading={props.eager === true && i === 0 ? undefined : "lazy"}
                decoding="async"
                aria-hidden={!active}
              />
            );
            if (props.variant === "phone") {
              return (
                <div key={s.src} className={active ? "phone is-active" : "phone"} aria-hidden={!active}>
                  {img}
                </div>
              );
            }
            return (
              <img
                key={s.src}
                className={active ? "shot is-active" : "shot"}
                src={s.src}
                alt={s.alt}
                width={props.width}
                height={props.height}
                loading={props.eager === true && i === 0 ? undefined : "lazy"}
                decoding="async"
                aria-hidden={!active}
              />
            );
          })}
        </div>
        {n > 1 ? (
          <button type="button" className="carousel-nav next" aria-label="下一张" onClick={() => go(1)}>
            ›
          </button>
        ) : null}
      </div>
      <div className="carousel-bar">
        <span>{slide.label}</span>
        {n > 1 ? (
          <div className="carousel-dots">
            {props.slides.map((s, i) => (
              <button
                key={s.src}
                type="button"
                aria-label={`切换到${s.label}`}
                aria-current={i === index ? "true" : undefined}
                onClick={() => setIndex(i)}
              />
            ))}
          </div>
        ) : null}
      </div>
    </div>
  );
}

export function App(): JSX.Element {
  const [theme, toggleTheme] = useTheme();

  return (
    <div className="page">
      <header className="top">
        <a className="brand" href="#">
          <img src={asset("icon.svg")} alt="BadBot 图标" width={22} height={22} />
          <span>BadBot</span>
        </a>
        <nav aria-label="主导航">
          <a href="#advantages">能做什么</a>
          <a href="#deploy">部署</a>
          <a href="#download">下载</a>
          <a href={DOCS}>文档</a>
          <a href={REPO}>GitHub</a>
          <button
            type="button"
            className="theme-toggle"
            onClick={toggleTheme}
            aria-label={theme === "dark" ? "切换到浅色主题" : "切换到深色主题"}
          >
            [{theme === "dark" ? "浅色" : "深色"}]
          </button>
        </nav>
      </header>

      <main>
        <section className="hero">
          <h1>Build your own bot.</h1>
          <p className="intro">
            装在你自己服务器上的 bot：<br />
            浏览器打开就能用，手机、Telegram、飞书都能找它。
          </p>
          <p className="meta">
            一直开着，危险的事先问你 · 基于 <a href={PI}>pi</a> 1.7.0 · Apache‑2.0
          </p>
          <div className="cta">
            <a className="btn primary" href="#deploy">
              <Terminal size={15} aria-hidden="true" />
              <span>部署到服务器</span>
            </a>
            <a className="btn" href={REPO}>
              <span>在 GitHub 上查看</span>
              <ArrowUpRight size={15} aria-hidden="true" />
            </a>
          </div>
          <ShotCarousel
            variant="shot"
            width={1920}
            height={1200}
            eager
            label="单聊界面预览"
            slides={themeSlides("chat", theme, {
              modern: "现代界面：管家定时检查服务器磁盘并清理归档",
              classic: "经典界面：管家定时检查服务器磁盘并清理归档",
            })}
          />
          <p className="shot-note">现代与经典两套界面，设置中一键切换；右上角可预览深浅色。</p>
        </section>

        <section id="advantages">
          <h2>能做什么</h2>
          <p className="section-lead">部署一次，电脑浏览器、手机、Telegram、飞书找的都是它。</p>
          <div className="cards">
            {ADVANTAGES.map((item) => {
              const Icon = item.icon;
              return (
                <article key={item.title} className="card">
                  <div className="card-head">
                    <Icon size={17} className="card-icon" aria-hidden="true" />
                    <h3>{item.title}</h3>
                  </div>
                  <p>{item.body}</p>
                </article>
              );
            })}
          </div>
        </section>

        <section id="preview">
          <h2>一个早上的实录</h2>
          <p>你睡觉的时候它在服务器上。到点自己醒来干活，要动手先问你；中间的命令细节折叠在记录里。</p>
          <div className="log" role="table" aria-label="管家一个早上的运行记录">
            {MORNING.map((row, i) => (
              <div key={i} className={`row ${row.kind}`} role="row">
                <span className="t" role="cell">
                  {row.t}
                </span>
                <span className="k" role="cell">
                  {row.tag}
                </span>
                <span className="x" role="cell">
                  {row.text}
                </span>
              </div>
            ))}
          </div>

          <div className="subblock">
            <h3>几个 bot 拉个群</h3>
            <p>被 @ 的必须回，没 @ 的自己决定要不要说。</p>
            <ShotCarousel
              variant="shot"
              width={1920}
              height={1200}
              label="群聊界面预览"
              slides={themeSlides("group", theme, {
                modern: "现代界面：三个 bot 在群里协作安排事务",
                classic: "经典界面：三个 bot 在群里协作安排事务",
              })}
            />
          </div>

          <div className="phone-showcase">
            <div className="phone-copy">
              <h3>手机上用</h3>
              <p>
                手机浏览器打开你的 BadBot 地址，登录后「添加到主屏幕」，就是一个能收推送的 App。iPhone 和 Android 都行，不用装包。
              </p>
            </div>
            <ShotCarousel
              variant="phone"
              width={901}
              height={1950}
              label="手机 PWA 界面预览"
              slides={themeSlides("phone", theme, {
                modern: "手机 PWA 上的 BadBot，现代界面",
                classic: "手机 PWA 上的 BadBot，经典界面",
              })}
            />
          </div>
        </section>

        <section id="deploy">
          <h2>部署到服务器</h2>
          <p>一台能跑 Docker 的 Linux 机器就够：</p>
          <Shell
            lines={[
              "git clone https://github.com/xxzworker/badbot.git && cd badbot",
              "cp .env.example .env",
              "docker compose up -d --build",
              "docker compose exec pibot node packages/server/dist/admin.js set-password",
            ]}
          />
          <p>
            容器以普通用户运行，只能碰自己的数据卷和你挂进去的目录。服务只监听本机的 <code>127.0.0.1:8787</code>
            ，对外用 Caddy 或 nginx 加 HTTPS；没有域名就用 Tailscale。不用 Docker、用 systemd 常驻、备份和恢复，见{" "}
            <a href={DOCS}>部署文档</a>。
          </p>
        </section>

        <section id="quickstart">
          <h2>先在本机试试</h2>
          <p>不用服务器，也不用 key。需要 Node.js 22.19+：</p>
          <Shell
            lines={[
              "# 离线演示模型，只照剧本走；去掉变量就是正式模式",
              "git clone https://github.com/xxzworker/badbot.git && cd badbot",
              "corepack enable && pnpm install && pnpm build",
              "PIBOT_FAKE_MODEL=1 pnpm start",
            ]}
          />
          <p>
            打开 <code>http://127.0.0.1:8787</code>，设个密码就能聊。换真实模型：在「设置 → 模型与密钥」填 key。
          </p>
        </section>

        <section id="download">
          <h2>下载桌面 App</h2>
          <p>
            桌面 App 可以连你的服务器，也可以自带服务端在本机跑（这时电脑关了它也就停了）。安装包在 Releases 页面。
          </p>
          <div className="downloads">
            {DOWNLOADS.map((d) => (
              <a key={`${d.os}-${d.arch}`} className="btn download-btn" href={RELEASES}>
                <span className="download-label">
                  <Download size={15} aria-hidden="true" />
                  <span>
                    {d.os} · {d.arch}
                  </span>
                </span>
                <span className="ext">{d.file}</span>
              </a>
            ))}
          </div>
          <p className="note">macOS 版还没签名，第一次打开请右键 → 打开。</p>
        </section>

        <section id="non-goals">
          <h2>还做不到的</h2>
          <ul className="not-built">
            {NOT_BUILT.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </section>

        <section id="english" lang="en">
          <h2>English</h2>
          <p>
            <strong>Build your own bot.</strong> BadBot is a bot you host on your own server. Open it in a browser,
            add it to your phone's home screen, or talk to it on Telegram or Feishu: it is the same bot with the same
            memory. It stays on when your computer is off, wakes up on schedules and webhooks, works on your machines
            over SSH, and asks before anything dangerous. You bring your own model keys. The interface is Chinese for
            now.
          </p>
          <p>
            Read the <a href={`${REPO}/blob/main/README.en.md`}>English README</a> on GitHub.
          </p>
        </section>
      </main>

      <footer>
        <div className="footer-links">
          <a href={REPO}>GitHub</a>
          <a href={DOCS}>文档</a>
          <a href={LICENSE_URL}>Apache-2.0</a>
          <a href={PI}>基于 pi</a>
        </div>
        <span className="footer-domain">badbot.cc</span>
      </footer>
    </div>
  );
}
