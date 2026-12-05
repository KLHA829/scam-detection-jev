# Architecture

Three local processes: the Node bot (`whatsapp-bot.js`), the pure-Go `wa-bridge` WhatsApp sidecar, and the Python PII mask worker (`jevlike_serve.py`). Live-code egress is locked by the egress gate in `scripts/ci-static-gates.js`.

## What leaves the machine

- WhatsApp traffic between `wa-bridge` and WhatsApp.
- Masked text sent to the operator-configured OpenAI-compatible LLM API.
- One-time setup downloads: the encoder `hfl/chinese-roberta-wwm-ext` and the PII head checkpoint.
- The manual/cron PhishTank snapshot refresh (`scripts/update-threat-feeds.js`), outside the live message path.

All state and the mask worker stay local; nothing else is sent off-machine at runtime.
