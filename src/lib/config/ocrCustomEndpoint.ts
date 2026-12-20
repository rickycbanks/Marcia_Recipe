/**
 * Validation and normalization for the owner-configured custom OCR endpoint.
 *
 * The custom provider exists so the owner can point Marcia Recipe at a local
 * AI server (Ollama, LM Studio) or any unlisted OpenAI-compatible service.
 * Because local AI is the point, loopback/private-network endpoints are
 * allowed over plain HTTP. Public hosts MUST use HTTPS — sending an API key
 * (or even a recipe photo) over unencrypted HTTP to a remote host is never
 * acceptable.
 *
 * See docs/OCR-SETUP.md ("Custom endpoint") for the documented rule.
 */

import { isIP } from "node:net";
import { badRequest } from "@/lib/errors";

/** Hostnames that only ever refer to the local machine or local network. */
const LOCAL_HOSTNAMES = new Set(["localhost", "host.docker.internal"]);
const LOCAL_HOSTNAME_SUFFIXES = [".localhost", ".local"];

function stripIpv6Brackets(hostname: string): string {
  if (hostname.startsWith("[") && hostname.endsWith("]")) {
    return hostname.slice(1, -1);
  }
  return hostname;
}

function isPrivateOrLoopbackIpv4(ip: string): boolean {
  const parts = ip.split(".").map((part) => Number(part));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  const [a, b] = parts as [number, number, number, number];
  if (a === 127) return true; // loopback 127.0.0.0/8
  if (a === 10) return true; // RFC1918
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
  if (a === 192 && b === 168) return true; // RFC1918
  if (a === 169 && b === 254) return true; // link-local
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  return false;
}

function isPrivateOrLoopbackIpv6(ip: string): boolean {
  const lower = ip.toLowerCase();
  if (lower === "::1") return true; // loopback
  // IPv4-mapped ::ffff:a.b.c.d — evaluate the embedded v4 address.
  const mapped = /^(?:0*:){0,5}0*ffff:(.+)$/.exec(lower);
  if (mapped) {
    const tail = mapped[1]!;
    if (tail.includes(".")) return isPrivateOrLoopbackIpv4(tail);
    const groups = tail.split(":").map((group) => parseInt(group || "0", 16));
    if (groups.length <= 2) {
      const hi = groups[groups.length - 2] ?? 0;
      const lo = groups[groups.length - 1] ?? 0;
      return isPrivateOrLoopbackIpv4(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
    }
    return false;
  }
  const firstGroup = parseInt(lower.split(":")[0] || "0", 16);
  if (firstGroup >= 0xfc00 && firstGroup <= 0xfdff) return true; // ULA fc00::/7
  if (firstGroup >= 0xfe80 && firstGroup <= 0xfebf) return true; // link-local fe80::/10
  return false;
}

/**
 * True when the hostname is a loopback/private IP literal or a local-only
 * hostname. DNS names cannot be proven private without resolving them, so the
 * plain-HTTP allowance is deliberately narrow and documented.
 */
export function isLocalOrPrivateHost(hostname: string): boolean {
  const host = stripIpv6Brackets(hostname.trim().toLowerCase()).replace(/\.$/, "");
  if (!host) return false;
  const version = isIP(host);
  if (version === 4) return isPrivateOrLoopbackIpv4(host);
  if (version === 6) return isPrivateOrLoopbackIpv6(host);
  if (LOCAL_HOSTNAMES.has(host)) return true;
  return LOCAL_HOSTNAME_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

/**
 * Validate and normalize an owner-configured base URL:
 * - must be a non-empty http/https URL
 * - no embedded credentials, query string, or fragment
 * - trailing slashes are stripped (e.g. `http://localhost:11434/v1/` →
 *   `http://localhost:11434/v1`)
 * - plain `http://` is rejected unless the host is loopback/private
 *
 * Throws an actionable BAD_REQUEST on failure.
 */
export function normalizeCustomBaseUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw badRequest("Custom OCR endpoint base URL is required.");
  }
  if (trimmed.length > 500) {
    throw badRequest("Custom OCR endpoint base URL is too long.");
  }

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw badRequest(
      "Custom OCR endpoint base URL is not a valid URL. Example: http://localhost:11434/v1",
    );
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw badRequest("Custom OCR endpoint base URL must use http:// or https://.");
  }
  if (url.username || url.password) {
    throw badRequest("Custom OCR endpoint base URL must not contain embedded credentials.");
  }
  if (url.search || url.hash) {
    throw badRequest("Custom OCR endpoint base URL must not include a query string or fragment.");
  }
  if (url.protocol === "http:" && !isLocalOrPrivateHost(url.hostname)) {
    throw badRequest(
      "Unencrypted http:// is only allowed for localhost or private-network addresses. " +
        "Use https:// for remote endpoints.",
    );
  }

  // Normalize path: collapse trailing slashes, keep any path prefix (e.g. /v1).
  url.pathname = url.pathname.replace(/\/+$/, "") || "/";
  const normalized = url.toString();
  return normalized.endsWith("/") ? normalized.slice(0, -1) : normalized;
}
