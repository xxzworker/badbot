# BadBot 团队部署

给团队每人一个 BadBot：一人一个容器、一个数据卷，会话、工作区、记忆、生成的图和密钥互不相通；前面一个 Caddy 按子域名转发（`alice.art.example.com` → alice 的容器）。只有一个人用时，直接用根目录的 `docker-compose.yml`（[部署](deploy.md)）。

## 第一次

在服务器上的仓库根目录：

```sh
docker build -t pibot:latest .                                   # 所有人共用这一个镜像
node scripts/tenants/tenants.mjs add alice --domain art.example.com
node scripts/tenants/tenants.mjs add bob                         # 之后的人沿用同一个域名
docker compose -f deploy/tenants/compose.yml up -d
node scripts/tenants/tenants.mjs password alice
node scripts/tenants/tenants.mjs password bob
```

每个人都要设置一次密码，地址是 `https://<名字>.<域名>`；忘记密码或需要重置时，再运行 `node scripts/tenants/tenants.mjs password <名字>`。

- 名单在 `deploy/tenants/tenants.json`，`compose.yml` 和 `Caddyfile` 由它生成，别手改；`list` 看名单，`remove <名字>` 移除（数据卷保留，确认不要了再删）。整个 `deploy/tenants/` 只留在服务器上，不进仓库。
- 所有容器共用 `deploy/tenants/.env`（有的话），可以放 `TZ` 之类的公共设置；不要放密钥。
- 给美术用的助手：在 设置 → 助手 → 能力 里关掉「在服务器上读写文件和执行命令」，只留联网和生图，更安全，也不会去碰命令行。
- DNS：把 `*.art.example.com` 指向这台机器，开放 80 和 443。Caddy 自动申请 HTTPS 证书。各容器不对外开放端口，只能经过 Caddy 访问。

## 生图和模型的密钥

别把公司的原始密钥发进每个容器。前面放一个 OpenAI 兼容的中转（new-api、one-api，或者反代 GPT 的 CLIProxyAPI），每人发一个子密钥，按人限额、看用量，需要时单独停掉。每个人在 设置 → 模型 → 生图服务 里填中转地址和自己的子密钥；对话模型同理。

## 升级、回滚、备份

升级前先给每个人的数据备份，并保留旧镜像：

```sh
docker compose -f deploy/tenants/compose.yml exec pibot-alice tar czf - -C /data . > alice-$(date +%F).tgz
docker tag pibot:latest pibot:pre-$(date +%Y%m%d)
git pull && docker build -t pibot:latest .
docker compose -f deploy/tenants/compose.yml up -d --force-recreate
```

回滚：`PIBOT_IMAGE=pibot:pre-YYYYMMDD docker compose -f deploy/tenants/compose.yml up -d --force-recreate`。新版本做过数据库迁移时，旧版本会拒绝启动，先把升级前的备份恢复回那个人自己的卷。备份要包含整个 `/data`（数据库、会话、媒体、工作区、密钥），并存到这台机器以外。

每个空闲容器的内存占用要实测：先起一个，用 `docker stats` 看，再估算整个团队需要多少。
