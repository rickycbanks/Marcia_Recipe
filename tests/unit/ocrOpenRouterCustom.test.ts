/**
 * No-network tests for the OpenRouter and custom OpenAI-compatible OCR
 * providers. Covers:
 *   - Custom base-URL validation/normalization (http vs https rule, trailing
 *     slashes, private/loopback allowances, rejected credentials/query)
 *   - Encrypted config storage, secret retention, and sanitized booleans
 *   - Dispatcher selection for openrouter and custom with mocked fetch
 *   - Two-pass request shapes, optional API key, strict-schema retry,
 *     heuristic fallback, page-numbered errors, and response-size guard
 */

import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resetEnvCache } from "@/lib/env";
import { ensureDataRoot } from "@/lib/storage/dataRoot";
import { resetKeyringCache } from "@/lib/config/ocrCrypto";
import {
  normalizeCustomBaseUrl,
  isLocalOrPrivateHost,
} from "@/lib/config/ocrCustomEndpoint";
import {
  DEFAULT_OPENROUTER_MODEL,
  getCustomSecrets,
  getEffectiveOcrProvider,
  getOpenRouterSecrets,
  getSanitizedOcrConfig,
  savePrivateOcrConfig,
} from "@/lib/config/ocrPrivate";
import { recognizeAndExtractRecipe } from "@/lib/imports/providers/dispatcher";
import { recognizeAndExtractWithCustomPages } from "@/lib/imports/providers/custom";
import { OCR_LIMITS } from "@/lib/validation/constants";

function makeKeyringEnv(keyId = "test-key"): string {
  const key = randomBytes(32).toString("base64url");
  return `${keyId}:${key}`;
}

const structuredJson = (title: string) =>
  JSON.stringify({
    title,
    description: null,
    prepMinutes: 10,
    cookMinutes: 20,
    totalMinutes: null,
    servings: 4,
    ingredients: [{ quantity: "2", unit: "cups", name: "flour", note: null }],
    steps: ["Mix.", "Bake."],
    notes: "Serve warm.",
  });

const pass1Markdown = "# Test Recipe\n## Ingredients\n- 2 cups flour\n## Instructions\n1. Mix.\n2. Bake.";

function makeFetchMock(options: {
  pass1Text?: string;
  pass2Json?: string;
  pass2RejectStructuredOnce?: boolean;
  onRequest?: (url: string, body: Record<string, unknown>, headers: Record<string, string>) => void;
}) {
  let pass2Calls = 0;
  const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const urlStr = typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url;
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    const headers = (init?.headers ?? {}) as Record<string, string>;
    options.onRequest?.(urlStr, body, headers);

    const messages = (body.messages ?? []) as { role?: string; content?: unknown }[];
    const hasImage = Array.isArray(messages[0]?.content)
      ? (messages[0]!.content as { type?: string; image_url?: unknown }[]).some(
          (part) => part.type === "image_url" && Boolean(part.image_url),
        )
      : false;

    if (hasImage) {
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: options.pass1Text ?? pass1Markdown } }],
        }),
        { status: 200 },
      );
    }

    pass2Calls += 1;
    if (options.pass2RejectStructuredOnce && body.response_format) {
      return new Response("response_format unsupported", { status: 400 });
    }
    return new Response(
      JSON.stringify({
        choices: [
          { message: { content: options.pass2Json ?? structuredJson("Test Recipe") } },
        ],
      }),
      { status: 200 },
    );
  });
  return { fetchImpl, getPass2Calls: () => pass2Calls };
}

/* -------------------------------------------------------------------------- */
/*  Custom base URL validation/normalization                                  */
/* -------------------------------------------------------------------------- */

describe("normalizeCustomBaseUrl", () => {
  it("trims, strips trailing slashes, and preserves the /v1 path prefix", () => {
    expect(normalizeCustomBaseUrl("  http://localhost:11434/v1/  ")).toBe(
      "http://localhost:11434/v1",
    );
    expect(normalizeCustomBaseUrl("http://localhost:11434/")).toBe("http://localhost:11434");
    expect(normalizeCustomBaseUrl("http://localhost:1234/v1///")).toBe(
      "http://localhost:1234/v1",
    );
    expect(normalizeCustomBaseUrl("https://api.example.com/v1/")).toBe(
      "https://api.example.com/v1",
    );
  });

  it("allows plain http for loopback/private addresses and local hostnames", () => {
    const allowed = [
      "http://localhost:11434/v1",
      "http://127.0.0.1:11434/v1",
      "http://127.5.5.5:11434/v1",
      "http://10.0.0.5:1234/v1",
      "http://172.16.0.2:1234/v1",
      "http://172.31.255.1:1234/v1",
      "http://192.168.1.50:1234/v1",
      "http://169.254.1.2:1234/v1",
      "http://100.64.0.1:1234/v1",
      "http://[::1]:11434/v1",
      "http://[fd00::1]:11434/v1",
      "http://host.docker.internal:11434/v1",
      "http://ollama.local:11434/v1",
      "http://app.localhost:11434/v1",
    ];
    for (const url of allowed) {
      expect(() => normalizeCustomBaseUrl(url)).not.toThrow();
      expect(normalizeCustomBaseUrl(url)).toBe(url);
    }
  });

  it("accepts https for public hosts", () => {
    expect(normalizeCustomBaseUrl("https://ocr.example.com/v1")).toBe(
      "https://ocr.example.com/v1",
    );
  });

  it("rejects unencrypted http for public/remote hosts", () => {
    expect(() => normalizeCustomBaseUrl("http://example.com/v1")).toThrow(/Unencrypted http/);
    expect(() => normalizeCustomBaseUrl("http://172.15.0.1:1234/v1")).toThrow(/Unencrypted http/);
    expect(() => normalizeCustomBaseUrl("http://192.169.0.1:1234/v1")).toThrow(/Unencrypted http/);
  });

  it("rejects empty, malformed, non-http, credential, and query URLs", () => {
    expect(() => normalizeCustomBaseUrl("")).toThrow(/required/);
    expect(() => normalizeCustomBaseUrl("   ")).toThrow(/required/);
    expect(() => normalizeCustomBaseUrl("not a url")).toThrow(/not a valid URL/);
    expect(() => normalizeCustomBaseUrl("ftp://localhost:11434/v1")).toThrow(/http:\/\/ or https:\/\//);
    expect(() => normalizeCustomBaseUrl("file:///tmp/model")).toThrow(/http:\/\/ or https:\/\//);
    expect(() => normalizeCustomBaseUrl("https://user:pass@example.com/v1")).toThrow(
      /embedded credentials/,
    );
    expect(() => normalizeCustomBaseUrl("https://example.com/v1?token=abc")).toThrow(/query string/);
    expect(() => normalizeCustomBaseUrl("https://example.com/v1#frag")).toThrow(/query string/);
  });

  it("classifies local/private hosts", () => {
    expect(isLocalOrPrivateHost("localhost")).toBe(true);
    expect(isLocalOrPrivateHost("localhost.")).toBe(true);
    expect(isLocalOrPrivateHost("ml.local")).toBe(true);
    expect(isLocalOrPrivateHost("host.docker.internal")).toBe(true);
    expect(isLocalOrPrivateHost("192.168.0.10")).toBe(true);
    expect(isLocalOrPrivateHost("::1")).toBe(true);
    expect(isLocalOrPrivateHost("example.com")).toBe(false);
    expect(isLocalOrPrivateHost("8.8.8.8")).toBe(false);
    expect(isLocalOrPrivateHost("")).toBe(false);
  });
});

/* -------------------------------------------------------------------------- */
/*  Config storage, secrets, sanitization                                     */
/* -------------------------------------------------------------------------- */

describe("OpenRouter and custom encrypted config", () => {
  let root: string | undefined;

  afterEach(async () => {
    if (root) await rm(root, { recursive: true, force: true });
    delete process.env.DATA_ROOT;
    delete process.env.PRIVATE_CONFIG_KEYRING;
    resetEnvCache();
    resetKeyringCache();
    root = undefined;
  });

  async function setup(): Promise<string> {
    root = await mkdtemp(join(tmpdir(), "ocr-openrouter-custom-"));
    process.env.DATA_ROOT = root;
    process.env.PRIVATE_CONFIG_KEYRING = makeKeyringEnv();
    resetEnvCache();
    resetKeyringCache();
    await ensureDataRoot();
    return root;
  }

  it("rejects activating OpenRouter without an API key", async () => {
    await setup();
    await expect(savePrivateOcrConfig({ activeProvider: "openrouter" })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    expect(await getEffectiveOcrProvider()).toBe("tesseract");
  });

  it("saves OpenRouter key and model and defaults the model", async () => {
    await setup();
    await savePrivateOcrConfig({
      activeProvider: "openrouter",
      openrouter: { apiKey: "sk-or-test-secret-12345" },
    });
    expect(await getEffectiveOcrProvider()).toBe("openrouter");
    const secrets = await getOpenRouterSecrets();
    expect(secrets).toEqual({
      apiKey: "sk-or-test-secret-12345",
      model: DEFAULT_OPENROUTER_MODEL,
    });
    expect(DEFAULT_OPENROUTER_MODEL).toBe("google/gemini-2.5-flash");
  });

  it("retains the OpenRouter key when changing only the model", async () => {
    await setup();
    await savePrivateOcrConfig({
      activeProvider: "openrouter",
      openrouter: { apiKey: "sk-or-keep-12345678", model: "openai/gpt-4o-mini" },
    });
    await savePrivateOcrConfig({
      openrouter: { model: "anthropic/claude-sonnet-4" },
    });
    const secrets = await getOpenRouterSecrets();
    expect(secrets).toEqual({
      apiKey: "sk-or-keep-12345678",
      model: "anthropic/claude-sonnet-4",
    });
  });

  it("rejects invalid OpenRouter model names on save", async () => {
    await setup();
    await expect(
      savePrivateOcrConfig({
        activeProvider: "openrouter",
        openrouter: { apiKey: "sk-or-test-key-12345", model: "bad model name!" },
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("rejects activating custom without base URL and model", async () => {
    await setup();
    await expect(savePrivateOcrConfig({ activeProvider: "custom" })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    await expect(
      savePrivateOcrConfig({
        activeProvider: "custom",
        custom: { baseUrl: "http://localhost:11434/v1" },
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      savePrivateOcrConfig({
        activeProvider: "custom",
        custom: { model: "qwen2.5vl:7b" },
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(await getEffectiveOcrProvider()).toBe("tesseract");
  });

  it("saves custom endpoint without an API key and normalizes the base URL", async () => {
    await setup();
    await savePrivateOcrConfig({
      activeProvider: "custom",
      custom: { baseUrl: "http://localhost:11434/v1/", model: "qwen2.5vl:7b" },
    });
    expect(await getEffectiveOcrProvider()).toBe("custom");
    expect(await getCustomSecrets()).toEqual({
      baseUrl: "http://localhost:11434/v1",
      apiKey: null,
      model: "qwen2.5vl:7b",
    });
  });

  it("rejects unencrypted http public base URLs on save", async () => {
    await setup();
    await expect(
      savePrivateOcrConfig({
        activeProvider: "custom",
        custom: { baseUrl: "http://example.com/v1", model: "some-model" },
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(await getEffectiveOcrProvider()).toBe("tesseract");
  });

  it("retains custom base URL, model, and key when patched with blanks", async () => {
    await setup();
    await savePrivateOcrConfig({
      activeProvider: "custom",
      custom: {
        baseUrl: "https://ocr.example.com/v1",
        apiKey: "custom-secret-key-12345",
        model: "my-vision-model",
      },
    });
    await savePrivateOcrConfig({
      activeProvider: "custom",
      custom: { baseUrl: "  ", model: "", apiKey: "" },
    });
    expect(await getCustomSecrets()).toEqual({
      baseUrl: "https://ocr.example.com/v1",
      apiKey: "custom-secret-key-12345",
      model: "my-vision-model",
    });
  });

  it("sanitized config exposes only configured booleans for new providers, never secrets", async () => {
    const dir = await setup();
    await savePrivateOcrConfig({
      activeProvider: "custom",
      custom: {
        baseUrl: "http://192.168.1.50:1234/v1",
        apiKey: "super-secret-custom-key",
        model: "qwen2.5vl:7b",
      },
      openrouter: { apiKey: "sk-or-super-secret-key", model: "google/gemini-2.5-flash" },
    });
    const sanitized = await getSanitizedOcrConfig();
    expect(sanitized.configured.custom).toBe(true);
    expect(sanitized.configured.openrouter).toBe(true);
    expect(sanitized.configured.mistral).toBe(false);
    expect(sanitized.configured.gemini).toBe(false);
    const json = JSON.stringify(sanitized);
    expect(json).not.toContain("super-secret");
    expect(json).not.toContain("192.168.1.50");
    expect(json).not.toContain("qwen2.5vl");
    expect(json).not.toContain("gemini-2.5-flash");

    // On-disk envelope is encrypted: no plaintext secrets or base URL.
    const rawEnvelope = await readFile(join(dir, "config", "ocr.private.json"), "utf8");
    expect(rawEnvelope).not.toContain("super-secret");
    expect(rawEnvelope).not.toContain("192.168.1.50");
  });

  it("returns null secrets when unconfigured", async () => {
    await setup();
    expect(await getOpenRouterSecrets()).toBeNull();
    expect(await getCustomSecrets()).toBeNull();
  });
});

/* -------------------------------------------------------------------------- */
/*  Dispatcher selection + two-pass pipelines (mocked fetch)                   */
/* -------------------------------------------------------------------------- */

describe("dispatcher with OpenRouter and custom providers (no-network)", () => {
  let root: string | undefined;

  afterEach(async () => {
    if (root) await rm(root, { recursive: true, force: true });
    delete process.env.DATA_ROOT;
    delete process.env.PRIVATE_CONFIG_KEYRING;
    resetEnvCache();
    resetKeyringCache();
    root = undefined;
  });

  async function setup(): Promise<void> {
    root = await mkdtemp(join(tmpdir(), "ocr-dispatch-new-"));
    process.env.DATA_ROOT = root;
    process.env.PRIVATE_CONFIG_KEYRING = makeKeyringEnv();
    resetEnvCache();
    resetKeyringCache();
    await ensureDataRoot();
  }

  it("dispatches openrouter to OpenRouter Chat Completions with auth and default model", async () => {
    await setup();
    await savePrivateOcrConfig({
      activeProvider: "openrouter",
      openrouter: { apiKey: "sk-or-test-key-12345" },
    });

    const calls: { url: string; body: Record<string, unknown>; headers: Record<string, string> }[] = [];
    const { fetchImpl } = makeFetchMock({
      pass2Json: structuredJson("OpenRouter Recipe"),
      onRequest: (url, body, headers) => calls.push({ url, body, headers }),
    });

    const image = Buffer.from("fake-image");
    const result = await recognizeAndExtractRecipe(image, "image/png", {
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    expect(result.status).toBe("ai-normalized");
    expect(result.draft.title).toBe("OpenRouter Recipe");
    expect(result.draft.ingredients[0]).toMatchObject({ quantity: 2, unit: "cups", name: "flour" });
    expect(calls).toHaveLength(2);

    for (const call of calls) {
      expect(call.url).toBe("https://openrouter.ai/api/v1/chat/completions");
      expect(call.headers.Authorization).toBe("Bearer sk-or-test-key-12345");
      expect(call.body.model).toBe(DEFAULT_OPENROUTER_MODEL);
      expect(call.body.temperature).toBe(0);
    }

    // Pass 1 carries the image as an image_url data URI and the shared prompt.
    const pass1Messages = calls[0]!.body.messages as { role: string; content: unknown }[];
    const pass1Parts = pass1Messages[0]!.content as { type: string; text?: string; image_url?: { url?: string } }[];
    expect(pass1Parts[0]).toMatchObject({ type: "text" });
    expect(pass1Parts[0]!.text).toContain("Transcribe");
    expect(pass1Parts[0]!.text).toContain("Markdown");
    expect(pass1Parts[0]!.text).toContain("1/2");
    expect(pass1Parts.find((part) => part.type === "image_url")?.image_url?.url).toBe(
      `data:image/png;base64,${image.toString("base64")}`,
    );

    // Pass 2 is text-only with system prompt, extraction prefix, strict schema.
    const pass2Messages = calls[1]!.body.messages as { role: string; content: string }[];
    expect(pass2Messages[0]!.role).toBe("system");
    expect(pass2Messages[0]!.content).toContain("JSON object");
    expect(pass2Messages[1]!.content).toContain("Test Recipe");
    expect(pass2Messages[1]!.content).not.toContain("data:image");
    const responseFormat = calls[1]!.body.response_format as {
      type: string;
      json_schema: { name: string; strict: boolean; schema: unknown };
    };
    expect(responseFormat.type).toBe("json_schema");
    expect(responseFormat.json_schema.name).toBe("recipe_extraction");
    expect(responseFormat.json_schema.strict).toBe(true);
    expect(responseFormat.json_schema.schema).toBeDefined();
  });

  it("dispatches custom to the configured local base URL without an auth header when keyless", async () => {
    await setup();
    await savePrivateOcrConfig({
      activeProvider: "custom",
      custom: { baseUrl: "http://localhost:11434/v1/", model: "qwen2.5vl:7b" },
    });

    const calls: { url: string; body: Record<string, unknown>; headers: Record<string, string> }[] = [];
    const { fetchImpl } = makeFetchMock({
      pass2Json: structuredJson("Local Recipe"),
      onRequest: (url, body, headers) => calls.push({ url, body, headers }),
    });

    const result = await recognizeAndExtractRecipe(Buffer.from("fake-image"), "image/png", {
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    expect(result.status).toBe("ai-normalized");
    expect(result.draft.title).toBe("Local Recipe");
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call.url).toBe("http://localhost:11434/v1/chat/completions");
      expect(call.body.model).toBe("qwen2.5vl:7b");
      expect(call.headers.Authorization).toBeUndefined();
    }
  });

  it("sends a Bearer header for a custom endpoint configured with an API key", async () => {
    await setup();
    await savePrivateOcrConfig({
      activeProvider: "custom",
      custom: {
        baseUrl: "https://ocr.example.com/v1",
        apiKey: "custom-endpoint-secret",
        model: "my-model",
      },
    });

    const headersSeen: Record<string, string>[] = [];
    const { fetchImpl } = makeFetchMock({
      onRequest: (_url, _body, headers) => headersSeen.push(headers),
    });

    const result = await recognizeAndExtractRecipe(Buffer.from("fake-image"), "image/png", {
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(result.status).toBe("ai-normalized");
    expect(headersSeen).toHaveLength(2);
    for (const headers of headersSeen) {
      expect(headers.Authorization).toBe("Bearer custom-endpoint-secret");
    }
  });

  it("retries pass 2 once without response_format when the endpoint rejects strict schema", async () => {
    await setup();
    await savePrivateOcrConfig({
      activeProvider: "custom",
      custom: { baseUrl: "http://localhost:1234/v1", model: "local-vision" },
    });

    const responseFormats: unknown[] = [];
    const { fetchImpl, getPass2Calls } = makeFetchMock({
      pass2RejectStructuredOnce: true,
      pass2Json: structuredJson("Retry Recipe"),
      onRequest: (_url, body) => {
        const messages = (body.messages ?? []) as { content?: unknown }[];
        if (!Array.isArray(messages[0]?.content)) {
          responseFormats.push(body.response_format);
        }
      },
    });

    const result = await recognizeAndExtractRecipe(Buffer.from("fake-image"), "image/png", {
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    expect(result.status).toBe("ai-normalized");
    expect(result.draft.title).toBe("Retry Recipe");
    // pass 2 attempted twice (with then without response_format)
    expect(getPass2Calls()).toBe(2);
    expect(responseFormats[0]).toBeDefined();
    expect(responseFormats[1]).toBeUndefined();
  });

  it("falls back to heuristic parsing when pass 2 fails for openrouter/custom", async () => {
    await setup();
    await savePrivateOcrConfig({
      activeProvider: "custom",
      custom: { baseUrl: "http://localhost:11434/v1", model: "qwen2.5vl:7b" },
    });

    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      const messages = (body.messages ?? []) as { content?: unknown }[];
      const hasImage = Array.isArray(messages[0]?.content);
      if (hasImage) {
        return new Response(
          JSON.stringify({ choices: [{ message: { content: pass1Markdown } }] }),
          { status: 200 },
        );
      }
      return new Response("Internal error", { status: 500 });
    });

    const result = await recognizeAndExtractRecipe(Buffer.from("fake-image"), "image/png", {
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(result.status).toBe("heuristic-fallback");
    expect(result.draft.title).toBe("Test Recipe");
    expect(result.draft.ingredients.length).toBeGreaterThan(0);
  });

  it("aborts multi-page custom OCR naming the failing page", async () => {
    await setup();
    await savePrivateOcrConfig({
      activeProvider: "custom",
      custom: { baseUrl: "http://localhost:11434/v1", model: "qwen2.5vl:7b" },
    });

    let pageCalls = 0;
    const fetchImpl = vi.fn(async () => {
      pageCalls += 1;
      if (pageCalls === 1) {
        return new Response(
          JSON.stringify({ choices: [{ message: { content: "# Page 1" } }] }),
          { status: 200 },
        );
      }
      return new Response("Service unavailable", { status: 503 });
    });

    await expect(
      recognizeAndExtractWithCustomPages(
        [
          { buffer: Buffer.from("p1"), mimeType: "image/png" },
          { buffer: Buffer.from("p2"), mimeType: "image/png" },
        ],
        fetchImpl as unknown as typeof fetch,
      ),
    ).rejects.toMatchObject({ code: "UPSTREAM_FETCH", message: expect.stringContaining("page 2") });
  });

  it("rejects an oversized custom provider response before parsing", async () => {
    await setup();
    await savePrivateOcrConfig({
      activeProvider: "custom",
      custom: { baseUrl: "http://localhost:11434/v1", model: "qwen2.5vl:7b" },
    });

    const fetchImpl = vi.fn(async () => {
      return new Response(JSON.stringify({ choices: [] }), {
        status: 200,
        headers: { "content-length": String(OCR_LIMITS.maxResponseBytes + 1) },
      });
    });

    await expect(
      recognizeAndExtractRecipe(Buffer.from("fake-image"), "image/png", {
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({ code: "UPSTREAM_FETCH" });
  });

  it("does not log OpenRouter or custom secrets", async () => {
    await setup();
    await savePrivateOcrConfig({
      activeProvider: "custom",
      custom: {
        baseUrl: "http://localhost:11434/v1",
        apiKey: "secret-custom-endpoint-key",
        model: "qwen2.5vl:7b",
      },
    });
    const { fetchImpl } = makeFetchMock({});
    const { logger } = await import("@/lib/logger");
    const spies = [
      vi.spyOn(logger, "debug"),
      vi.spyOn(logger, "info"),
      vi.spyOn(logger, "warn"),
      vi.spyOn(logger, "error"),
    ];
    await recognizeAndExtractRecipe(Buffer.from("fake-image"), "image/png", {
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const logged = spies
      .flatMap((spy) => spy.mock.calls)
      .map((args) => JSON.stringify(args))
      .join("\n");
    expect(logged).not.toContain("secret-custom-endpoint-key");
    expect(logged).not.toContain("data:image");
    expect(logged).not.toContain("2 cups flour");
    vi.restoreAllMocks();
  });
});
