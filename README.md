# OpenAIWorkersAI

An OpenAI-compatible Cloudflare Workers AI Gateway supporting Chat, Vision/Multimodal, Reasoning control, Embeddings, Image Generation, Audio (ASR/TTS), Decision/Extraction models (`clairic`, `clef`), and a Rich Telegram Monitoring Bot with Tehran Jalali timestamps (`Asia/Tehran`).

## Endpoints

Base URL: `https://openai-workers-ai.matin-ai-gateway.workers.dev/v1`

- `GET  /health` — Public health check + current Tehran time
- `GET  /v1/models` — Live Cloudflare Workers AI model catalog + OpenAI aliases
- `POST /v1/chat/completions` — Text, Vision (`image_url`), Streaming (`stream: true`), Tool Calling, Reasoning/Thinking control, and bridges for `clairic`, `clef`, `moondream`, `distilbert`, `reranker`, `m2m100`
- `POST /v1/embeddings` — Text embeddings (`@cf/baai/bge-m3`, `@cf/qwen/qwen3-embedding-0.6b`, `@cf/google/embeddinggemma-2`, etc.)
- `POST /v1/images/generations` — Image generation (`@cf/black-forest-labs/flux-1-schnell`, `flux-2-klein-4b/9b`, `flux-2-dev`, `leonardo/phoenix-1.0`, `lucid-origin`) supporting `b64_json` and temporary KV-hosted `url`
- `POST /v1/audio/transcriptions` — Speech-to-text (`@cf/openai/whisper-large-v3-turbo`, `@cf/deepgram/nova-3`)
- `POST /v1/audio/speech` — Text-to-speech (`@cf/deepgram/aura-2-en`)
- `POST /v1/run/<model>` — Raw Workers AI pass-through for any `@cf/...` model
- `POST /telegram/webhook` — Telegram Bot Rich Admin Panel

## Authentication

Pass your API key via any standard header:
- `Authorization: Bearer <API_KEY>`
- `x-api-key: <API_KEY>`
- `api-key: <API_KEY>`

## Convenience Model Aliases

| Alias | Cloudflare Model |
|---|---|
| `gpt-4o` / `gemma-4` | `@cf/google/gemma-4-26b-a4b-it` |
| `gpt-4o-mini` / `sealion` | `@cf/aisingapore/gemma-sea-lion-v4-27b-it` |
| `gpt-4.1` / `qwen-3.8` | `@cf/qwen/qwen3.8-27b` |
| `gpt-4.1-mini` / `glm-4.7-flash` | `@cf/zai-org/glm-4.7-flash` |
| `gpt-3.5-turbo` / `llama-3.3-70b` | `@cf/meta/llama-3.3-70b-instruct-fp8-fast` |
| `o3-mini` | `@cf/openai/gpt-oss-120b` |
| `llama-4-scout` | `@cf/meta/llama-4-scout-17b-16e-instruct` |
| `moondream` | `@cf/moondream/moondream3.1-9B-A2B` |
| `clairic` | `@cf/cloudflare/clairic-flash` |
| `clef` | `@cf/cloudflare/clef-flash` |
| `bge-m3` / `text-embedding-3-large` | `@cf/baai/bge-m3` |
| `flux` / `dall-e-3` | `@cf/black-forest-labs/flux-1-schnell` |
| `flux-2` | `@cf/black-forest-labs/flux-2-klein-4b` |
| `whisper-1` | `@cf/openai/whisper-large-v3-turbo` |
| `tts-1` | `@cf/deepgram/aura-2-en` |

## Deployment

```bash
npm install
npx wrangler deploy
npx wrangler secret put API_KEY
npx wrangler secret put TG_BOT_TOKEN
npx wrangler secret put CF_ACCOUNT_ID
npx wrangler secret put CF_API_TOKEN
npx wrangler secret put TG_WEBHOOK_SECRET
```
