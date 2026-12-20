# Cloud OCR setup (PRIVATE_CONFIG_KEYRING)

[← Back to Marcia Recipe](../README.md)

Server-side OCR (Mistral, Gemini, OpenRouter, and a custom OpenAI-compatible endpoint)
requires encryption keys stored in `PRIVATE_CONFIG_KEYRING`. The owner selects the
site-wide OCR provider in Admin Settings (`/admin/settings`). Available providers:

| Provider | Required fields | Notes |
| --- | --- | --- |
| **Tesseract** | _(none)_ | Browser-side only; always available, no API key needed. Runs locally in the user's browser. |
| **Mistral** | API key | Server-side two-pass: `mistral-ocr-latest` for OCR, `mistral-small-latest` for structured extraction. |
| **Gemini** | API key (+ optional model) | Server-side two-pass via the Google Generative Language API. Default model `gemini-3-flash-preview` for both passes; selectable in Admin Settings. |
| **OpenRouter** | API key (+ optional model) | Server-side two-pass via OpenRouter's OpenAI-compatible Chat Completions API. Default model `google/gemini-2.5-flash` for both passes; any vision-capable OpenRouter model id can be configured. |
| **Custom** | Base URL + model (+ optional API key) | Server-side two-pass via any OpenAI-compatible Chat Completions endpoint: local AI (Ollama, LM Studio) or an unlisted service. The model must accept image input. |

Users **cannot** choose or override the provider at import time — the admin-selected provider is
used for all server-side OCR calls. Tesseract always runs in the browser; the cloud providers run
server-side when configured. Legacy providers (Veryfi, Google Document AI) have been removed; their
credentials are safely discarded on the next settings save.

All server-side providers use the same shared extraction contract: pass 1 turns each page image
into structured Markdown, and pass 2 extracts one recipe into the shared strict JSON schema.
The shared system/user prompts ask the model to treat the source as a cookbook page, keep
quantity/unit/name/note in separate ingredient fields, preserve fractions and step paragraphs,
and copy notes/tips verbatim. Provider failures still fall back to the heuristic parser on pass-1
text, so review the returned draft before saving.

## OpenRouter

OpenRouter exposes an OpenAI-compatible Chat Completions API at
`https://openrouter.ai/api/v1/chat/completions`. Marcia Recipe uses it for both passes with one
admin-selected vision-capable model:

1. Create an account at <https://openrouter.ai> and generate an API key at
   <https://openrouter.ai/keys>.
2. Add credits to the OpenRouter account at <https://openrouter.ai/settings/credits> — OCR calls
   are billed per token (image input plus text output) and fail if the account has no credit.
3. In Admin Settings (`/admin/settings`), select **OpenRouter**, paste the API key, and optionally
   set the model.
4. Save. The provider becomes active for all server-side OCR imports.

**Model choice.** The default is `google/gemini-2.5-flash`, a well-known vision-capable model.
Any OpenRouter model id that accepts image input and returns text can be entered in the model field
(for example `openai/gpt-4o-mini` or another `google/gemini-*` id). Model ids are listed at
<https://openrouter.ai/models>; filter for image input. Leave the model field blank to keep the
saved model or the default. Both passes use the same model, so pick a vision model that also
follows JSON instructions well.

Pass 2 requests strict `json_schema` output. If a selected model rejects that structured
`response_format`, Marcia Recipe retries pass 2 once without `response_format`; the shared prompt
still asks for JSON only.

The API key and model are stored only in the encrypted `ocr.private.json` envelope (never in env
or logs). The GET settings endpoint reports only configured booleans, never key values.

## Custom OpenAI-compatible endpoint

The **Custom** provider lets you use local AI or any unlisted OpenAI-compatible Chat Completions
service. It sends requests to `<base URL>/chat/completions` for both passes.

### Ollama example

1. Install Ollama and pull a **vision-capable** model (text-only models cannot perform pass 1):
   ```sh
   ollama pull qwen2.5vl:7b
   # or another vision model such as llava:13b / llama3.2-vision
   ```
2. Make sure Ollama is listening (the default local API is `http://localhost:11434`). If Marcia
   Recipe runs in Docker on Linux, use an address the container can reach (for example the host's
   private LAN IP, or `http://host.docker.internal:11434` on Docker Desktop).
3. In Admin Settings, select **Custom** and enter:
   - **Base URL:** `http://localhost:11434/v1`
   - **Model:** the exact local model name, e.g. `qwen2.5vl:7b`
   - **API Key:** leave blank (Ollama needs no key)
4. Save.

### LM Studio example

1. In LM Studio, download and load a vision-capable model, then start the local server from the
   **Developer / Local Server** tab (default `http://localhost:1234`).
2. In Admin Settings, select **Custom** and enter:
   - **Base URL:** `http://localhost:1234/v1`
   - **Model:** the model identifier shown by LM Studio's server (for example
     `qwen2-vl-7b-instruct`)
   - **API Key:** leave blank, or enter one if you enabled authentication on the server
3. Save.

Other OpenAI-compatible services work the same way: provide the base URL that ends before
`/chat/completions` (usually including `/v1`), the model id, and an API key if the service requires
one. The model must accept OpenAI-style `image_url` content parts (base64 data URIs) and return
text.

`qwen2.5-vl` class models and `llava` are examples only; smaller or text-only local models may
not read recipe photos reliably. Extraction quality varies by model.

### Base URL rules

The base URL is validated and normalized when saved:

- Must be a non-empty `http://` or `https://` URL.
- Trailing slashes are stripped (any path prefix such as `/v1` is preserved).
- Embedded credentials (`user:pass@host`), query strings, and fragments are rejected.
- **Unencrypted `http://` is only accepted for loopback or private-network hosts**:
  `localhost`, `*.localhost`, `*.local`, `host.docker.internal`, loopback/private IP literals
  (`127.0.0.0/8`, `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `169.254.0.0/16`,
  `100.64.0.0/10`), IPv6 loopback (`::1`), ULA (`fc00::/7`), and link-local (`fe80::/10`).
- Remote/public endpoints **must use `https://`**. Plain HTTP to a public host is rejected so an
  API key and recipe images are never sent in cleartext across the internet.

### Local-network security tradeoff

URL imports go through `ssrfSafeFetch`, which blocks loopback and private-network addresses to
prevent server-side request forgery. Local AI is the entire point of the custom OCR provider, so
**the custom provider intentionally bypasses those SSRF rules** and uses plain `fetch` against
the owner-configured base URL. This path is only reachable through owner-only OCR requests and
cannot be pointed at arbitrary URLs by import users. Guards still applied:

- Per-pass request timeout (`AbortSignal.timeout`) and an upstream response-size cap
  (`OCR_LIMITS.maxResponseBytes`).
- Base URL validation/normalization on save and again before each request (including the
  http/https rule above).
- The image is sent only to the endpoint the owner configured; nothing else in the app (including
  URL imports) uses this plain-fetch path.

Only configure an endpoint you trust, and keep owner accounts secure — the owner controls where
recipe photos and OCR text are sent. If the Marcia Recipe server can reach a private network, the
configured endpoint can too; do not point it at an untrusted service. All custom-provider secrets
(base URL, optional API key, model) are stored in the encrypted `ocr.private.json` envelope and are
never returned by the settings GET API (which reports only configured booleans) or written to
logs.

## Provider quality notes

Mistral extraction uses cookbook layout rules to retain optional ingredients, measurement
units, full instruction paragraphs, handwritten additions, and notes from all columns.
Volume yields such as “Makes 2 cups” go in notes rather than becoming a serving count.
The second pass uses Mistral Small for better extraction fidelity; its token pricing and
latency differ from the previous Ministral 3B model. Provider failures still use the
existing heuristic fallback, so review the returned draft before saving.

Gemini pass 1 asks the vision model to re-write the page as **structured Markdown** (title,
yield/time line, bullet ingredients, numbered steps, labelled notes) rather than to transcribe
verbatim: Google’s recitation filter blocks near-verbatim reproduction of copyrighted cookbook
text, while the structured transformation passes. The pass-1 prompt also asks the model to
mentally rotate sideways or upside-down pages and to write fractions in ASCII (`1/2`), which the
downstream parser expects. If pass 1 is still recitation-blocked, the provider falls back to a
single direct image(s) → JSON extraction call. The shared extraction prompt and strict schema
are the same as Mistral’s, so the cookbook layout rules apply to Gemini too. OpenRouter and custom
endpoints reuse the same pass-1 structured-Markdown prompt and pass-2 extraction prompt/schema.

Upload photos with the text upright when possible. A sideways photo may be marked upright in
EXIF, so automatic metadata rotation cannot reliably repair it. Gemini’s vision pass-1 usually
reads rotated pages correctly, but in the cookbook evaluation a sideways photo misread ⅓ as ½
with another provider; check ingredient amounts before saving. Extraction cannot reliably
repair incorrect source text. See [OCR evaluation](OCR-EVALUATION.md) for reproduction.

Generate and configure the encryption key automatically:

```sh
# Initial setup (writes PRIVATE_CONFIG_KEYRING to your env file):
npm run cli:setup-private-config-keyring -- --env-target .env

# Print the keyring value (for manual inspection or backup):
npm run cli:setup-private-config-keyring -- --env-target .env --print

# Rotate the key (prepend a new key, keep old keys for decryption):
npm run cli:setup-private-config-keyring -- --env-target .env --rotate

# Use a custom key ID (default is "main"):
npm run cli:setup-private-config-keyring -- --env-target .env --key-id backup

# For a systemd-managed deployment:
npm run cli:setup-private-config-keyring -- --env-target /etc/marcia-recipe/marcia-recipe.env
```

The CLI writes only to the explicit `--env-target` path, refuses to overwrite symlinks, rejects
duplicate `PRIVATE_CONFIG_KEYRING` assignments in the target file, and sets mode `0600` on POSIX
systems. The keyring is a comma-separated list of `keyId:base64url` pairs — the first key encrypts,
all keys decrypt (for rotation).

Without `PRIVATE_CONFIG_KEYRING`, only browser-local Tesseract OCR is available. Cloud provider
credentials cannot be saved without an encryption key. In Docker Compose the variable is optional
(`${PRIVATE_CONFIG_KEYRING:-}`) so legacy operation continues to work. **You must retain and secure
the keyring separately** — losing it makes stored cloud credentials (including the custom
endpoint's base URL and model) unrecoverable.
