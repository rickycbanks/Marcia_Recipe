# Security & privacy notes

[← Back to Marcia Recipe](../README.md)

## Design

- Auth.js (next-auth v5) Credentials provider with JWT sessions — **no database adapter**
- JWTs carry only the account ID and session version — never capabilities
- Capabilities are reloaded from the account file on **every** protected operation
- Login rate limiting by username and client address
- Secure, HTTP-only, SameSite cookies
- Same-origin validation on all cookie-authenticated mutations
- Owner password reset via local CLI (no email dependency)

## Operational notes

- Guest capabilities reload from the account file on every protected request — revocation is immediate
- JWTs contain only the account ID and session version; they are **not** the authorization source of truth
- Private recipe pages, search entries, media, API responses, and personal data are **not** service-worker cached
- URL import validates protocol, ports, DNS results, redirects, response size, content type, and timeouts
- The custom OCR endpoint provider intentionally bypasses SSRF-safe fetching so the owner can use local AI (Ollama/LM Studio) on loopback/private networks; it uses plain fetch with timeouts, a response-size cap, base-URL validation (`http://` only for loopback/private hosts; `https://` for public hosts), and is reachable only through owner-only OCR requests. All other outbound imports remain on `ssrfSafeFetch`.
- Recipe imports and OCR produce drafts; nothing is saved until the owner reviews and submits
- Keep `DATA_ROOT` outside the repository and never commit `.env` or backup archives
