# pibot — one container: API + WebSocket + web UI on one port.
#   docker compose up -d
#   docker compose exec pibot node packages/server/dist/admin.js set-password
# See docs/deploy.md.

# Pinned so an upgrade and its rollback run on the same Node; 22.19 is the floor (pi, undici 8).
ARG NODE_VERSION=22.23.4
ARG WITH_BROWSER=0
ARG WITH_FFMPEG=0

FROM node:${NODE_VERSION}-bookworm-slim AS build
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/protocol/package.json packages/protocol/
COPY packages/core/package.json packages/core/
COPY packages/server/package.json packages/server/
COPY packages/web/package.json packages/web/
RUN --mount=type=cache,id=pnpm,target=/root/.local/share/pnpm/store pnpm install --frozen-lockfile
COPY packages packages
RUN pnpm build
# drop dev dependencies (vite, vitest, typescript...) from the runtime image: a --prod install over a
# full one only unlinks the root's dev dependencies and leaves the rest in place, so start it fresh
RUN --mount=type=cache,id=pnpm,target=/root/.local/share/pnpm/store \
  rm -rf node_modules packages/*/node_modules && pnpm install --frozen-lockfile --prod

FROM node:${NODE_VERSION}-bookworm-slim AS runtime
ARG WITH_BROWSER=0
ARG WITH_FFMPEG=0
# Shown on the storage page; .git is not in the build context. Pass it with
#   PIBOT_VERSION="$(git log -1 --format='%h · %cs')" docker compose build
ARG PIBOT_VERSION=""
ENV PIBOT_VERSION=${PIBOT_VERSION}
# Minimal self-hosted agent toolset (justified in docs/deploy.md):
#   tini           PID 1 — reaps zombies from background jobs
#   ca-certificates TLS for model APIs, git, curl
#   curl           health checks and ad-hoc fetches from the workspace
#   git            workspace version control (bots run git, not sudo)
#   ripgrep        pi grep tool (`ensureTool("rg")`) — system `rg`, no GitHub download
#   fd-find        pi find tool (`ensureTool("fd")`, also accepts `fdfind`)
#   python3        scripts the bot writes in the workspace
#   procps         ps/kill for inspecting job processes
# PI_OFFLINE=1: if rg/fd were missing, pi would skip GitHub auto-download instead of hanging.
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    tini \
    ca-certificates \
    curl \
    git \
    ripgrep \
    fd-find \
    python3 \
    procps \
    openssh-client \
  && ln -sf /usr/bin/fdfind /usr/local/bin/fd \
  && rm -rf /var/lib/apt/lists/*

# watch_video needs ffmpeg/ffprobe; opt-in because the codecs add a few hundred MB.
RUN if [ "$WITH_FFMPEG" = "1" ]; then apt-get update && apt-get install -y --no-install-recommends ffmpeg && rm -rf /var/lib/apt/lists/*; fi

# The browser preset is opt-in because Chromium and its system libraries are large. The browser
# build must be the one @playwright/mcp itself expects, so it installs it; a plain playwright release
# pins a different Chromium revision that the MCP server cannot find.
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
# Xvfb and x11vnc give the browser a screen the owner can watch and take over (browser-display.ts).
RUN if [ "$WITH_BROWSER" = "1" ]; then npx -y @playwright/mcp@0.0.83 install-browser --with-deps chromium && chown -R node:node /ms-playwright \
  && apt-get update && apt-get install -y --no-install-recommends xvfb x11vnc && rm -rf /var/lib/apt/lists/*; fi

ENV NODE_ENV=production \
    PIBOT_HOST=0.0.0.0 \
    PIBOT_PORT=8787 \
    PIBOT_DATA_DIR=/data \
    PIBOT_WORKSPACE=/data/workspace \
    PI_OFFLINE=1 \
    NODE_OPTIONS=--no-warnings=ExperimentalWarning
WORKDIR /app
# The code stays root-owned: the bots run their shell commands as node, and must not be able to
# rewrite the server they run under. node owns only /data.
COPY --from=build /app /app
COPY THIRD_PARTY_NOTICES.md /app/
RUN mkdir -p /data/workspace /data/jobs && chown -R node:node /data
USER node
VOLUME ["/data"]
EXPOSE 8787
ENTRYPOINT ["tini", "--"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PIBOT_PORT||8787)+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "packages/server/dist/main.js"]
