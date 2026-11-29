/**
 * Opt-in live evaluation of the Gemini OCR provider against cookbook fixtures.
 * Never runs as part of the unit suite. Mirrors scripts/benchmark-ocr.ts but
 * exercises the Gemini path through the real encrypted-config code path.
 *
 * Makes paid/quota'd API requests — keep --delay-ms high enough to stay within
 * the free-tier RPM of the selected model (default 8s between requests).
 *
 * Usage (from repo root):
 *   node --import tsx scripts/benchmark-ocr-gemini.ts \
 *     --key-file /path/to/gemini-key.txt \
 *     --fixtures ocr_improvement_google_dev/recipeocrimprovement \
 *     --out local/ocr-evaluation/gemini
 * Options:
 *   --key-file     file containing the Gemini API key (last whitespace token)
 *   --fixtures     directory of <name>/<image>.<jpg|png> + <export>.md folders
 *   --out          output directory for artifacts (default local/ocr-evaluation)
 *   --model        Gemini model override (default: the configured default)
 *   --delay-ms     delay between API requests, ms (default 8000)
 *
 * Uses an isolated temporary DATA_ROOT and a throwaway keyring; it never reads
 * or modifies the site's private configuration. Outputs contain source text
 * and drafts, never the key. A run returns a failing exit code if any recipe
 * uses heuristic fallback.
 */
import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { recognizeAndExtractWithGeminiPages } from "../src/lib/imports/providers/gemini";
import { resetEnvCache } from "../src/lib/env";
import { resetKeyringCache } from "../src/lib/config/ocrCrypto";
import {
  DEFAULT_GEMINI_MODEL,
  GEMINI_MODELS,
  savePrivateOcrConfig,
  type GeminiModel,
} from "../src/lib/config/ocrPrivate";

const { values } = parseArgs({
  options: {
    "key-file": { type: "string" },
    fixtures: { type: "string", default: "recipeocrimprovement" },
    out: { type: "string", default: "local/ocr-evaluation" },
    model: { type: "string" },
    "delay-ms": { type: "string", default: "8000" },
  },
});

const key = values["key-file"]
  ? (await readFile(values["key-file"], "utf8")).trim().split(/\s+/).at(-1)
  : process.env.GEMINI_API_KEY;
if (!key) throw new Error("Provide --key-file or GEMINI_API_KEY.");

let geminiModel: GeminiModel | undefined;
if (values.model) {
  if (!(GEMINI_MODELS as readonly string[]).includes(values.model)) {
    throw new Error(`Unknown model: ${values.model}. Choices: ${GEMINI_MODELS.join(", ")}`);
  }
  geminiModel = values.model as GeminiModel;
}
const model = geminiModel ?? DEFAULT_GEMINI_MODEL;

// Isolate configuration from the site's encrypted credentials and mutable data.
const dataRoot = await mkdtemp(join(tmpdir(), "recipe-ocr-gemini-benchmark-"));
process.env.DATA_ROOT = dataRoot;
process.env.PRIVATE_CONFIG_KEYRING = `bench:${randomBytes(32).toString("base64url")}`;
delete process.env.MISTRAL_API_KEY;
resetKeyringCache();
resetEnvCache();
await savePrivateOcrConfig({
  activeProvider: "gemini",
  gemini: { apiKey: key, ...(geminiModel ? { model: geminiModel } : {}) },
});

const delayMs = Number(values["delay-ms"] ?? 8000);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const fixtures = resolve(values.fixtures!);
const out = resolve(values.out!);
await mkdir(out, { recursive: true });
const summary: Record<string, unknown>[] = [];
try {
  for (const dir of (await readdir(fixtures, { withFileTypes: true })).filter((d) => d.isDirectory())) {
    const folder = join(fixtures, dir.name);
    const files = await readdir(folder);
    const imageName = files.find((f) => /\.(jpg|jpeg|png|avif)$/i.test(f));
    const exportName = files.find((f) => f.endsWith(".md"));
    if (!imageName) continue;
    const image = await readFile(join(folder, imageName));
    const stem = basename(imageName).replace(/\.[^.]+$/, "");
    // Namespace artifacts by fixture directory so identically named images in
    // different fixture folders cannot overwrite each other's outputs.
    const outName = `${dir.name.replace(/[^\w.-]+/g, "-")}--${stem}`;
    const mime = /\.png$/i.test(imageName) ? "image/png" : /\.avif$/i.test(imageName) ? "image/avif" : "image/jpeg";
    const started = Date.now();
    const metadata: Record<string, unknown> = { model };
    const fetchImpl: typeof fetch = async (input, init) => {
      await sleep(delayMs);
      const body = JSON.parse(String(init?.body));
      const isPass2 = Boolean(body?.generationConfig?.responseSchema) &&
        !body?.contents?.[0]?.parts?.some((p: { inlineData?: unknown }) => p.inlineData);
      const response = await fetch(input, { ...init });
      if (response.ok) {
        const data = await response.clone().json();
        if (isPass2) {
          metadata.extractionUsage = data.usageMetadata ?? null;
          await writeFile(join(out, `${outName}.extraction.json`), JSON.stringify(data, null, 2));
        } else {
          metadata.ocrUsage = data.usageMetadata ?? null;
          metadata.finishReason = data.candidates?.[0]?.finishReason ?? null;
          await writeFile(join(out, `${outName}.ocr.json`), JSON.stringify(data, null, 2));
        }
      }
      return response;
    };
    const result = await recognizeAndExtractWithGeminiPages([{ buffer: image, mimeType: mime }], fetchImpl);
    const exported = exportName ? await readFile(join(folder, exportName), "utf8") : "";
    const ingredientBlock = /## Ingredients\s*\n([\s\S]*?)(?=\n## |$)/.exec(exported)?.[1] ?? "";
    const row = {
      fixture: dir.name,
      imageSha256: createHash("sha256").update(image).digest("hex"),
      ...metadata,
      elapsedMs: Date.now() - started,
      status: result.status,
      ingredients: result.draft.ingredients.length,
      exportedIngredients: (ingredientBlock.match(/^[-*] /gm) ?? []).length,
      steps: result.draft.steps.length,
    };
    await writeFile(join(out, `${outName}.draft.json`), JSON.stringify(result, null, 2));
    summary.push(row);
    console.log(JSON.stringify(row));
  }
  await writeFile(join(out, "summary.json"), JSON.stringify(summary, null, 2));
  if (!summary.length) throw new Error("No recipe images found in fixture subdirectories.");
  if (summary.some((row) => row.status !== "ai-normalized")) process.exitCode = 1;
} finally {
  await rm(dataRoot, { recursive: true, force: true });
}
