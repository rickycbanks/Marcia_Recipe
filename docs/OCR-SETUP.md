# Cloud OCR setup (PRIVATE_CONFIG_KEYRING)

[← Back to Marcia Recipe](../README.md)

Server-side OCR (Mistral, Gemini) requires encryption keys stored in
`PRIVATE_CONFIG_KEYRING`. The owner selects the site-wide OCR provider in Admin Settings
(`/admin/settings`). Available providers:

| Provider | Required fields | Notes |
| --- | --- | --- |
| **Tesseract** | _(none)_ | Browser-side only; always available, no API key needed. Runs locally in the user's browser. |
| **Mistral** | API key | Server-side two-pass: `mistral-ocr-latest` for OCR, `mistral-small-latest` for structured extraction. |
| **Gemini** | API key (+ optional model) | Server-side two-pass via the Google Generative Language API. Default model `gemini-3-flash-preview` for both passes; selectable in Admin Settings. |

Users **cannot** choose or override the provider at import time — the admin-selected provider is
used for all server-side OCR calls. Tesseract always runs in the browser; the cloud providers run
server-side when configured. Legacy providers (Veryfi, Google Document AI) have been removed; their
credentials are safely discarded on the next settings save.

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
are the same as Mistral’s, so the cookbook layout rules apply to Gemini too.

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
the keyring separately** — losing it makes stored cloud credentials unrecoverable.
