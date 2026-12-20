# Using Marcia Recipe

[← Back to Marcia Recipe](../README.md)

## First run

1. Start the app and visit `/setup`
2. Enter your `SETUP_TOKEN` to create the owner account
3. Log in and configure site settings (default visibility, theme) at `/admin/settings`

> The local CLI can create the owner without a web setup token:
> ```sh
> npm run cli:create-owner
> npm run cli:reset-password -- --username owner
> ```

## Adding recipes

- **Manual**: `/admin/recipes/new` — fill in title, ingredients, steps, notes, media, visibility
- **URL import**: `/admin` → Import panel → paste a recipe URL → review the draft → save
- **OCR import**: `/admin` → Import panel → select one or more recipe pages (multi-page recipes are recognized in page order) → arrange and remove pages → Recognize → review the extracted draft → save
- Imports and OCR **never** save directly — you always review a draft first

## Printing a recipe

- On any recipe page, click **Print view** to open `/recipes/<slug>/print` in a new tab
- The print view strips the site header, navigation, and footer and shows only the recipe:
  title, category/tags, description, prep/cook/total time, servings, difficulty, ingredients,
  numbered instructions, and notes
- Click the **Print** button to open the browser print dialog — the button is hidden on paper
- The print view uses the same visibility rules as the normal recipe page: restricted recipes
  return not found unless you are allowed to view them

## Inviting guests

1. `/admin/invitations` → New invitation
2. Choose capabilities (Read recipes / Use meal plans / Use shopping lists)
3. Set an expiry
4. Send the one-time invitation link — the secret is shown **only once**
5. The guest follows the link, creates an account, and lands with the assigned capabilities

## Meal planning & shopping lists

- `/meal-planner` — drag recipes into a weekly grid (requires `mealPlans.use`)
- Generate a shopping list from a plan (requires `shoppingLists.use`)
- `/shopping-lists` — check items off, add manual items, export

## Backups & maintenance

```sh
npm run cli:backup -- --data-root /var/lib/marcia-recipe
npm run cli:restore -- --file backups/marcia-backup-...tar.gz --dry-run
npm run cli:restore -- --file backups/marcia-backup-...tar.gz --force
npm run cli:migrate -- --data-root /var/lib/marcia-recipe
npm run cli:rebuild-indexes -- --data-root /var/lib/marcia-recipe
```

Always back up before migration or restore. Encrypted OCR configuration (`config/ocr.private.json`)
is included in backups, but backup recovery requires retaining the matching `PRIVATE_CONFIG_KEYRING`
— key loss makes stored cloud credentials unrecoverable. Restore validation runs before any canonical
files are replaced; `--force` is required to replace an existing data root.
