import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Account, RecipeDraft } from "@/types";
import { resetEnvCache } from "@/lib/env";
import { ensureDataRoot } from "@/lib/storage/dataRoot";
import { getRecipe } from "@/lib/storage/repositories/recipes";
import { createRecipe, updateRecipe } from "@/lib/recipes/service";
import { recipeDraftSchema, recipeSchema } from "@/lib/validation/schemas";

function owner(overrides: Partial<Account> = {}): Account {
  return {
    schemaVersion: 1,
    id: "00000000-0000-4000-8000-000000000001",
    username: "owner",
    displayName: "Owner",
    password: { algo: "scrypt", N: 16_384, r: 8, p: 1, salt: "salt", hash: "hash" },
    type: "owner",
    capabilities: [],
    sessionVersion: 1,
    disabledAt: null,
    createdViaInvitationId: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function draft(overrides: Partial<RecipeDraft> = {}): RecipeDraft {
  return {
    visibility: "owner",
    title: "Duplicate Ingredients",
    description: "",
    prepMinutes: null,
    cookMinutes: null,
    servings: null,
    difficulty: null,
    category: null,
    tags: [],
    sourceUrl: null,
    bookTitle: null,
    bookAuthor: null,
    bookPage: null,
    ingredients: [],
    steps: [],
    notesMarkdown: "",
    stagedMedia: [],
    ...overrides,
  };
}

const DUPLICATE_INGREDIENT = { quantity: 2, unit: "cup", name: "Flour", note: null };

describe("recipe drafts with duplicate ingredients", () => {
  it("accepts two ingredients with the same name and two identical rows", () => {
    const parsed = recipeDraftSchema.safeParse({
      visibility: "owner",
      title: "Double Flour",
      ingredients: [DUPLICATE_INGREDIENT, DUPLICATE_INGREDIENT],
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.ingredients).toHaveLength(2);
      expect(parsed.data.ingredients[0]).toEqual(parsed.data.ingredients[1]);
      expect(parsed.data.ingredients.map((i) => i.name)).toEqual(["Flour", "Flour"]);
    }
  });

  it("strips forged id/order keys from drafted ingredients", () => {
    const parsed = recipeDraftSchema.safeParse({
      visibility: "owner",
      title: "Forged Draft",
      ingredients: [
        { ...DUPLICATE_INGREDIENT, id: "forged", order: 99 },
        { ...DUPLICATE_INGREDIENT, id: "forged", order: 99 },
      ],
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      for (const ingredient of parsed.data.ingredients) {
        expect("id" in ingredient).toBe(false);
        expect("order" in ingredient).toBe(false);
      }
    }
  });
});

describe("recipe service duplicate persistence", () => {
  let root: string | undefined;

  afterEach(async () => {
    if (root) await rm(root, { recursive: true, force: true });
    delete process.env.DATA_ROOT;
    resetEnvCache();
    root = undefined;
  });

  async function freshRoot(): Promise<void> {
    root = await mkdtemp(join(tmpdir(), "marcia-recipe-"));
    process.env.DATA_ROOT = root;
    resetEnvCache();
    await ensureDataRoot();
  }

  it("creates and updates recipes with duplicate ingredients preserved", async () => {
    await freshRoot();
    const account = owner();
    const created = await createRecipe(
      account,
      draft({
        title: "Double Flour",
        ingredients: [DUPLICATE_INGREDIENT, DUPLICATE_INGREDIENT],
      }),
    );

    expect(created.ingredients).toHaveLength(2);
    expect(created.ingredients.map((i) => i.name)).toEqual(["Flour", "Flour"]);
    expect(created.ingredients.map((i) => i.order)).toEqual([0, 1]);
    expect(new Set(created.ingredients.map((i) => i.id)).size).toBe(2);

    const loaded = await getRecipe(created.id);
    expect(loaded?.ingredients).toHaveLength(2);
    expect(loaded?.ingredients.map((i) => i.name)).toEqual(["Flour", "Flour"]);
    expect(loaded?.ingredients).toEqual(created.ingredients);

    const updated = await updateRecipe(
      account,
      created.id,
      draft({
        title: "Triple Flour",
        ingredients: [
          DUPLICATE_INGREDIENT,
          DUPLICATE_INGREDIENT,
          { quantity: 1, unit: "cup", name: "Flour", note: "sifted" },
        ],
      }),
    );
    expect(updated.ingredients).toHaveLength(3);
    expect(updated.ingredients.map((i) => i.order)).toEqual([0, 1, 2]);
    expect(new Set(updated.ingredients.map((i) => i.id)).size).toBe(3);

    const reloaded = await getRecipe(created.id);
    expect(reloaded?.title).toBe("Triple Flour");
    expect(reloaded?.ingredients.map((i) => i.name)).toEqual(["Flour", "Flour", "Flour"]);
  });

  it("overwrites forged id/order keys so materialized recipes pass recipeSchema", async () => {
    await freshRoot();
    const forged = {
      ...draft({
        title: "Forged Ingredient Draft",
        ingredients: [DUPLICATE_INGREDIENT, DUPLICATE_INGREDIENT],
      }),
      // Bypass recipeDraftSchema (as a direct service caller could) with
      // forged id/order values that previously overrode the generated ones.
      ingredients: [
        { ...DUPLICATE_INGREDIENT, id: "forged-id", order: 7 },
        { ...DUPLICATE_INGREDIENT, id: "forged-id", order: 7 },
      ],
    } as unknown as RecipeDraft;

    const created = await createRecipe(owner(), forged);
    expect(recipeSchema.safeParse(created).success).toBe(true);
    expect(created.ingredients.map((i) => i.order)).toEqual([0, 1]);
    expect(created.ingredients.every((i) => i.id !== "forged-id")).toBe(true);
    expect(new Set(created.ingredients.map((i) => i.id)).size).toBe(2);
  });
});
