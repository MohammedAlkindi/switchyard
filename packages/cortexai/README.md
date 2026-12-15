# CortexAI

> **Experimental, not released.** The gateway answers with made-up text when no model provider is set up, and it ignores tool definitions, so do not point a coding agent at it. It is part of the [Switchyard](https://github.com/MohammedAlkindi/switchyard) repository, and the `fleet` command does not start it.

A modular AI chat desktop application built with PyQt5, supporting Claude (Anthropic) and OpenAI models with a built-in REST API, analytics dashboard, and optional local model inference.

## Features

- **Chat** — conversational interface powered by Anthropic Claude or OpenAI
- **Analytics** — real-time system metrics (CPU, memory, network, GPU)
- **Local models** — optional translation, sentiment analysis, and summarization via Hugging Face Transformers
- **REST API** — FastAPI server exposing `/v1/completions` and `/v1/models`
- **Audit log** — exportable compliance log of all interactions
- **Plugin system** — extensible plugin loader
- **Switchyard Integration** — model cost metering unified with `contextbill`

## Requirements

- Python 3.13+
- Windows / macOS / Linux

## Setup

1. **Install dependencies**
   ```bash
   pip install -r requirements.txt
   ```

2. **Configure environment**

   Copy `.env.example` to `.env` and fill in your API keys:
   ```bash
   cp .env.example .env
   ```

   ```env
   ANTHROPIC_API_KEY=your_anthropic_key
   OPENAI_API_KEY=your_openai_key
   ```

3. **Run Desktop App**
   ```bash
   python main.py
   ```

4. **Run Local API Gateway**
   ```bash
   uvicorn api.server:app --host 127.0.0.1 --port 8000
   ```
   Every request needs `Authorization: Bearer <token>`. Set `FLEET_GATEWAY_TOKEN`, or the server
   generates one and prints the file it was written to (`~/.switchyard/gateway-token`, or
   `FLEET_GATEWAY_TOKEN_FILE`). `fleet gateway` does this for you. Only loopback `Host` headers are
   accepted, there is no CORS, bodies are capped at 1 MiB (`CORTEXAI_MAX_BODY_BYTES`) and requests are
   rate limited (`CORTEXAI_RATE_LIMIT` per minute).
