# Privacy Policy

ContextGuard collects **zero analytics, zero telemetry, and zero account data**. All conversation transcripts, token counts, and session histories stay strictly on your local machine under `skills/contextguard/data/`.

## Outbound Network Requests

ContextGuard makes only the following optional read-only outbound requests:

1. **OpenRouter Model Catalog (`https://openrouter.ai/api/v1/models`)**
   - **Why:** Automatically fetches public context-window limits for newly released models (e.g., Gemini, Claude, GPT) and caches only `{ model_id: token_limit }` locally in `data/models.cache.json`.
   - **Data sent:** Standard HTTP GET with optional `If-None-Match` ETag header. No API key, no prompt text, no session IDs, and no user identifiers are sent.
   - **Offline / opt-out:** Fails silently to the bundled offline `models.seed.json`, `models.overrides.json`, and your local `data/models.user.json`.

2. **Models.dev Registry (`https://models.dev/api.json`)**
   - **Why:** Secondary fallback fetched only if OpenRouter fails or an active model is missing from the OpenRouter response.
   - **Data sent:** Standard HTTP GET with optional `If-None-Match` ETag header. No personal or conversation data is sent.
   - **Offline / opt-out:** Falls back silently to cached/seed limits.

3. **Google Fonts (`https://fonts.googleapis.com` in `contextguard-panel.html`)**
   - **Why:** Loads optional `Comic Neue` and `Fira Code` display fonts in the standalone HTML panel.
   - **Data sent:** Standard browser font stylesheet request (Google may see your IP and User-Agent).
   - **Offline / opt-out:** The panel falls back cleanly to system monospace/cursive fonts when offline or when external font requests are blocked.

## Local Data Storage
- `skills/contextguard/data/` stores local runtime files (`context_guard_live.json`, `context_guard_history.json`, `active_ui_session.json`, `models.cache.json`, `models.user.json`, `unknown_models.json`, `cdp_service.pid`, `cdp_service.log`). These paths are excluded by `.gitignore`.
- Run `node skills/contextguard/contextguard.js reset` at any time to delete local session history.

## Contact
Questions or privacy concerns can be reported via **GitHub Issues** or **GitHub Private Vulnerability Reporting** on `https://github.com/abhijitsvsk/Context_guard`.
