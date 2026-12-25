# syntax=docker/dockerfile:1

# The web app is the same files on every platform: build it once, natively, not again under emulation.
FROM --platform=$BUILDPLATFORM node:22-alpine AS builder
WORKDIR /build
COPY package.json package-lock.json* ./
RUN if [ -f package-lock.json ]; then npm ci; else npm install; fi
COPY tsconfig.json vite.config.ts index.html reader.html review.html practice.html sounds.html ./
COPY public ./public
COPY src ./src
ARG EBOOKS_COMMIT=""
ENV EBOOKS_COMMIT=${EBOOKS_COMMIT}
RUN npm run build

FROM python:3.12-alpine
WORKDIR /app
ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    EBOOKS_APP_NAME=read-aloud
RUN addgroup -S app && adduser -S app -G app && mkdir -p /data && chown app:app /data
COPY --from=builder /build/dist /app/dist
COPY server/server.py /app/server/server.py
USER app
VOLUME ["/data"]
EXPOSE 8097
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8097/healthz', timeout=3)" || exit 1
CMD ["python", "/app/server/server.py", "--port", "8097", "--static", "/app/dist", "--data", "/data"]
