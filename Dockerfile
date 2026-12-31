# syntax=docker/dockerfile:1

# ---------------------------------------------------------------------------
# Stage 1: build go-librespot (Spotify Connect daemon with device_auth + /auth/code)
# ---------------------------------------------------------------------------
FROM alpine:3.23 AS librespot-builder

ARG LIBRESPOT_REF=master

RUN apk add --no-cache \
      go \
      git \
      alsa-lib-dev \
      libogg-dev \
      libvorbis-dev \
      flac-dev \
      mpg123-dev \
      gcc \
      musl-dev \
      ca-certificates

RUN git clone --depth 1 --branch "${LIBRESPOT_REF}" \
      https://github.com/devgianlu/go-librespot.git /src/go-librespot

WORKDIR /src/go-librespot

RUN CGO_ENABLED=1 go build -v -o /out/go-librespot ./cmd/daemon

# ---------------------------------------------------------------------------
# Stage 2: build the Node.js application and prune dev dependencies
# ---------------------------------------------------------------------------
FROM node:22-alpine AS app-builder

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json ./
COPY src ./src

RUN npm run build && npm prune --omit=dev

# ---------------------------------------------------------------------------
# Stage 3: minimal production runtime
# ---------------------------------------------------------------------------
FROM node:22-alpine

RUN apk add --no-cache \
      ffmpeg \
      libogg \
      libvorbis \
      flac \
      mpg123 \
      alsa-lib \
      libgcc \
      ca-certificates

WORKDIR /app

COPY --from=librespot-builder /out/go-librespot /usr/local/bin/go-librespot

COPY --from=app-builder /app/package.json ./package.json
COPY --from=app-builder /app/node_modules ./node_modules
COPY --from=app-builder /app/dist ./dist
COPY public ./public

RUN mkdir -p /app/data

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    DATA_DIR=/app/data \
    FFMPEG_PATH=/usr/bin/ffmpeg \
    LIBRESPOT_PATH=/usr/local/bin/go-librespot \
    TRUST_PROXY=true

VOLUME ["/app/data"]

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/health || exit 1

CMD ["node", "dist/src/index.js"]
