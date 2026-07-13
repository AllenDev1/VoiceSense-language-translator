# VoiceSense — Live Language Translator

Real-time speech translation in the browser, powered by the OpenAI Realtime API over WebRTC.
Speak in any language; translated captions stream live, with optional spoken translation.

## Stack

- **Client** — React + Vite + TypeScript ([client/](client/)). Captures the mic, connects to OpenAI via WebRTC, renders live captions.
- **Server** — Node + Express ([server/](server/)). One job: mint short-lived Realtime session tokens so the OpenAI API key never reaches the browser.

## Setup

1. Copy `server/.env.example` to `server/.env` and set `OPENAI_API_KEY`.
2. Install everything:

   ```
   npm run install:all
   ```

3. Run both servers:

   ```
   npm run dev
   ```

4. Open http://localhost:5173, pick a target language, hit **Start translating**, and allow mic access.

## How it works

```
Browser ──POST /api/session──► Node server ──► OpenAI /v1/realtime/client_secrets
   │                                                (returns ephemeral key)
   └──WebRTC (mic audio + data channel)──► OpenAI Realtime API
                                                (streams captions / speech back)
```

- Captions-only mode uses `output_modalities: ["text"]` — fastest and cheapest.
- "Speak translation aloud" switches the session to audio output.
- Model is configurable via `REALTIME_MODEL` in `server/.env` (`gpt-realtime-2.1` default, `gpt-realtime-2.1-mini` for ~1/3 the cost).

## Roadmap

- [ ] Two-way conversation mode (auto-detect each speaker's language)
- [ ] Session cost meter
- [ ] Mobile app (React Native, reusing the session/token logic)
