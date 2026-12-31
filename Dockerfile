# Slim runtime host image for small free hosts (Render, Railway, Botkeep-like).
# Installs Node.js 22, git, bash and curl. It runs server-runtime projects and
# builds static/prebuilt ones. Docker is not available in this image, so
# "container" projects need the full image (Dockerfile.full).
FROM node:22-bookworm-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends git ca-certificates curl bash libsqlite3-0 \
    libnss3 libnspr4 libatk1.0-0 libatk-bridge2.0-0 libatspi2.0-0 libcups2 libdrm2 libdbus-1-3 libxkbcommon0 libxcomposite1 libxdamage1 libxfixes3 libxrandr2 libgbm1 libpango-1.0-0 libcairo2 libasound2 libx11-6 libx11-xcb1 libxcb1 libxcb-dri3-0 libxext6 libxi6 libxtst6 libxss1 libxshmfence1 libglib2.0-0 libexpat1 libfontconfig1 libfreetype6 fonts-liberation \
  && rm -rf /var/lib/apt/lists/*
# pnpm: many repositories carry a pnpm-lock.yaml and the host resolves the
# package manager from the lockfile. Without it those installs fail (exit 127).
RUN npm install -g pnpm@10 esbuild@0.25.0 && npm cache clean --force
# Chromium system libraries: @sparticuz/chromium and Playwright/Puppeteer need these
# shared objects (libnspr4, libnss3, libatk, libgbm, libxkbcommon, ...) to launch
# headless Chromium. Without them pages fail with "libnspr4.so: cannot open
# shared object file".
# libsqlite3-0: the bundled NSS in @sparticuz/chromium loads libsqlite3.so.0 for its cert database.

WORKDIR /app
COPY package.json index.js cron.js ./
COPY adapters ./adapters

ENV NODE_ENV=production \
    PORT=9100 \
    PANEL_RUNTIME_ROOT=/var/lib/panel-runtime \
    PANEL_RUNTIME_BUILD_TIMEOUT_MS=600000 \
    PANEL_RUNTIME_READY_TIMEOUT_MS=90000

EXPOSE 9100
CMD ["node", "index.js"]
