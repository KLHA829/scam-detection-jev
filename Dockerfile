FROM python:3.12-slim-bookworm AS mask-worker

WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends git libgomp1 \
  && rm -rf /var/lib/apt/lists/* \
  && useradd --create-home --uid 1000 worker
COPY requirements-torch.txt requirements.txt requirements-onnx.txt ./
RUN python -m pip install --no-cache-dir --upgrade pip \
  && python -m pip install --no-cache-dir --index-url https://download.pytorch.org/whl/cpu -r requirements-torch.txt \
  && python -m pip install --no-cache-dir -r requirements-onnx.txt \
  && python -m pip check

COPY jevlike_serve.py mask_spans.py pii_mask_head.py ./
COPY scripts/export_pii_mask_onnx.py scripts/
USER worker
RUN mkdir -p /home/worker/.cache
CMD ["python", "jevlike_serve.py"]

FROM golang:1.27-bookworm AS wa-bridge-builder

WORKDIR /src/wa-bridge
COPY wa-bridge/go.mod wa-bridge/go.sum ./
RUN go mod download

COPY wa-bridge/ ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/wa-bridge .

FROM node:26-bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
  && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production \
    NODE_OPTIONS=--max-old-space-size=256 \
    WA_TRANSPORT=whatsmeow \
    WA_BRIDGE_AUTO_START=1 \
    WA_BRIDGE_BIN=/app/wa-bridge/wa-bridge \
    WA_BRIDGE_DB_PATH=/data/wa-bridge.db \
    WA_BRIDGE_CURSOR_PATH=/data/wa-bridge-cursor.json \
    OPERATOR_MODE_PATH=/data/operator-mode.json \
    REVIEW_QUEUE_PATH=/data/review-queue.json \
    LLM_REVIEW_COOLDOWN_PATH=/data/llm-review-cooldown.json \
    BOT_CONTACT_NAMES_PATH=/data/bot-contact-names.json \
    USER_RESTORED_CHATS_PATH=/data/user-restored-chats.json \
    RECENT_CONTEXT_PATH=/data/recent-context.json \
    BLOCK_LOG_PATH=/data/blocks.jsonl

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY . .
COPY --from=wa-bridge-builder /out/wa-bridge /app/wa-bridge/wa-bridge
RUN mkdir -p /data && chown -R node:node /app /data

USER node
VOLUME ["/data"]

CMD ["node", "whatsapp-bot.js"]
