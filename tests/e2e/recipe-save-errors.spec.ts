import { expect, test } from "@playwright/test";

// Opt in against a disposable data directory; this test creates an owner.
// Note: adding a second owner-creating e2e spec means this file is best run
// on its own with RECIPE_MOBILE_TEST=1 (the Playwright config provisions a
// fresh temp DATA_ROOT when that variable is set).
test("save failures are visible and duplicate ingredients persist", async ({ page }) => {
  test.skip(!process.env.RECIPE_MOBILE_TEST, "Requires an isolated application data directory");
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 375, height: 800 });
  await page.goto("/setup");
  await page.getByLabel("Setup token").fill("e2e-setup-token");
  await page.getByLabel("Username", { exact: true }).fill("save-errors-owner");
  await page.getByLabel("Display name").fill("Save Errors Owner");
  await page.getByLabel("Password (min 10 characters)", { exact: true }).fill("mobile-test-password");
  await page.getByLabel("Confirm password").fill("mobile-test-password");
  await page.getByRole("button", { name: "Create owner account" }).click();
  await page.waitForURL("/");

  await page.goto("/admin/recipes/new");
  await page.getByLabel("Title", { exact: true }).fill("Save failure test");
  await page.getByLabel("Ingredient 1 name", { exact: true }).fill("Flour");
  await page.getByLabel("Ingredient 1 quantity", { exact: true }).fill("2");
  await page.getByLabel("Ingredient 1 unit", { exact: true }).fill("cup");
  await page.getByLabel("Ingredient 2 name", { exact: true }).fill("Flour");
  await page.getByLabel("Ingredient 2 quantity", { exact: true }).fill("2");
  await page.getByLabel("Ingredient 2 unit", { exact: true }).fill("cup");

  // Client-side validation errors are surfaced in the sticky action bar and
  // the top banner is scrolled into view.
  await page.getByLabel("Source URL", { exact: true }).fill("ftp://example.com/file");
  await page.getByRole("button", { name: "Create recipe", exact: true }).click();
  await expect(page.getByTestId("save-error")).toContainText("http or https");
  await expect(page.getByRole("alert")).toContainText("http or https");
  await expect(page.getByRole("alert")).toBeInViewport();
  await page.getByLabel("Source URL", { exact: true }).fill("");

  // A failed request must report the error and re-enable the save button
  // instead of leaving it stuck on "Saving…".
  await page.route("**/api/recipes", (route) =>
    route.request().method() === "POST" ? route.abort("failed") : route.continue(),
  );
  await page.getByRole("button", { name: "Create recipe", exact: true }).click();
  await expect(page.getByTestId("save-error")).toContainText("Could not reach the server");
  const submit = page.getByRole("button", { name: "Create recipe", exact: true });
  await expect(submit).toBeEnabled();
  await page.unroute("**/api/recipes");

  // Duplicate ingredients save normally and round-trip after reload.
  await submit.click();
  await page.waitForURL(/\/admin\/recipes\/[^/]+\/edit/);
  await page.reload();
  await expect(page.getByLabel("Ingredient 1 name", { exact: true })).toHaveValue("Flour");
  await expect(page.getByLabel("Ingredient 2 name", { exact: true })).toHaveValue("Flour");
  await expect(page.getByLabel("Ingredient 1 quantity", { exact: true })).toHaveValue("2");
  await expect(page.getByLabel("Ingredient 2 quantity", { exact: true })).toHaveValue("2");
});
