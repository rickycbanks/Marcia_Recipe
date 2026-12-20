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
  - URL import also tries to fetch a photo from the source page (structured recipe image first,
    then Open Graph/Twitter image, then large in-content photos). If one is found, it appears as a
    preview in the Import panel; click **Use photo** to attach it to the recipe on save or
    **Discard** to ignore it. A missing or failed photo never blocks the import.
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

## Cooking Mode

On any recipe page, select **Cooking Mode** for a distraction-free, full-screen view with large
ingredients and step-by-step instructions. Use the large Previous / Next buttons (or the left and
right arrow keys) to move through steps; Escape exits, and Finish exits from the last step. The
button appears for everyone who can view the recipe.

While cooking mode is open, the app requests the browser's Screen Wake Lock
(`navigator.wakeLock.request("screen")`) so the screen does not dim or lock, and re-acquires it when
you return to the tab. It also attempts fullscreen where available. If either feature is unsupported
or denied, cooking mode still works and shows a subtle note that the device may sleep; fullscreen is
optional.

### Device & browser support

Support for the Screen Wake Lock API (verified against MDN browser-compatibility data and Can I use
in December 2026):

| Platform | Wake Lock support |
| --- | --- |
| Chrome and Edge on desktop | Yes, Chrome/Edge 84+ |
| Chrome on Android and other Chromium Android browsers (Samsung Internet 14+, Opera 73+, Android WebView) | Yes |
| Safari on macOS | Yes, Safari 16.4+ |
| Safari on iOS / iPadOS | Yes, iOS/iPadOS 16.4+. Note: in standalone Home Screen web apps wake lock was broken on iOS 16.4–18.3 and fixed in iOS 18.4+. |
| Firefox on desktop and Android | Yes, Firefox 126+ (since May 2024) |
| Older browsers (e.g. Firefox 125 and below, Safari 16.3 and below, Chrome/Edge 83 and below) | No — the app falls back to normal cooking mode with a note |

- **Installed PWA / standalone context**: an installed app uses the same browser engine, so wake
  lock support is generally the same as in the browser on that device. The one known exception is
  iOS/iPadOS standalone Home Screen apps before 18.4 (see above).
- **Secure context required**: Screen Wake Lock requires HTTPS (or `localhost` during development).
  On plain-HTTP LAN addresses the API is unavailable, and cooking mode falls back gracefully; the
  same applies if the device's low-power mode or battery settings reject the request.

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
