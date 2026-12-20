import { notFound, permanentRedirect } from "next/navigation";
import { MarkdownView } from "@/components/MarkdownView";
import { PrintButton } from "@/components/PrintButton";
import { getSessionAccount } from "@/lib/authorization/guards";
import { getVisibleRecipeBySlug } from "@/lib/recipes/service";
import { formatQuantity } from "@/lib/shopping-lists/aggregate";
import { formatMinutesDuration } from "@/lib/duration";
import { normalizeMeasure } from "@/lib/units";

export const dynamic = "force-dynamic";

/**
 * If the markdown begins with an h1 or h2 that matches the provided section
 * title, drop it. The section already renders its own heading, so repeating it
 * would show "Notes" twice.
 */
function stripLeadingHeading(markdown: string, title: string): string {
  const escaped = title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`^\\s*(?:#{1,2})\\s+${escaped}\\s*\\n+`, "i");
  return markdown.replace(re, "");
}

interface Props {
  params: Promise<{ slug: string }>;
}

export async function generateMetadata({ params }: Props) {
  const { slug } = await params;
  const account = await getSessionAccount();
  const resolved = await getVisibleRecipeBySlug(slug, account);
  if (!resolved) return { title: "Recipe not found" };
  return {
    title: `${resolved.recipe.title} (Print)`,
    description: resolved.recipe.description || undefined,
  };
}

export default async function RecipePrintPage({ params }: Props) {
  const { slug } = await params;
  // Same authorization + data-loading path as the normal recipe detail page.
  const account = await getSessionAccount();
  const resolved = await getVisibleRecipeBySlug(slug, account);
  if (!resolved) notFound(); // restricted recipes behave exactly like missing ones
  const { recipe, viaAlias } = resolved;
  if (viaAlias) permanentRedirect(`/recipes/${recipe.slug}/print`);

  const totalMinutes = (recipe.prepMinutes ?? 0) + (recipe.cookMinutes ?? 0) || null;
  const ingredients = [...recipe.ingredients].sort((a, b) => a.order - b.order);
  const steps = [...recipe.steps].sort((a, b) => a.order - b.order);

  return (
    <article className="print-recipe mx-auto flex w-full max-w-2xl flex-col gap-6 bg-background text-foreground">
      <div className="no-print flex justify-end">
        <PrintButton />
      </div>

      <header className="flex flex-col gap-2 border-b border-border pb-4">
        <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
          {recipe.category ? <span className="badge">{recipe.category}</span> : null}
          {recipe.tags.map((t) => (
            <span key={t} className="badge">
              #{t}
            </span>
          ))}
        </div>
        <h1 className="font-display text-4xl font-bold leading-tight">{recipe.title}</h1>
        {recipe.description ? <p className="text-lg text-muted-foreground">{recipe.description}</p> : null}
        <dl className="flex flex-wrap gap-x-6 gap-y-1 text-sm text-muted-foreground">
          {recipe.prepMinutes !== null ? (
            <div className="flex gap-1">
              <dt className="font-medium">Prep:</dt>
              <dd>{formatMinutesDuration(recipe.prepMinutes)}</dd>
            </div>
          ) : null}
          {recipe.cookMinutes !== null ? (
            <div className="flex gap-1">
              <dt className="font-medium">Cook:</dt>
              <dd>{formatMinutesDuration(recipe.cookMinutes)}</dd>
            </div>
          ) : null}
          {totalMinutes !== null ? (
            <div className="flex gap-1">
              <dt className="font-medium">Total:</dt>
              <dd>{formatMinutesDuration(totalMinutes)}</dd>
            </div>
          ) : null}
          {recipe.servings !== null ? (
            <div className="flex gap-1">
              <dt className="font-medium">Servings:</dt>
              <dd>{formatQuantity(recipe.servings)}</dd>
            </div>
          ) : null}
          {recipe.difficulty ? (
            <div className="flex gap-1">
              <dt className="font-medium">Difficulty:</dt>
              <dd className="capitalize">{recipe.difficulty}</dd>
            </div>
          ) : null}
        </dl>
      </header>

      <section>
        <h2 className="mb-3 font-display text-2xl font-semibold">Ingredients</h2>
        <ul className="flex flex-col gap-1.5">
          {ingredients.map((ingredient) => {
            const measure =
              ingredient.quantity === null
                ? { quantity: null, unit: ingredient.unit }
                : normalizeMeasure(ingredient.quantity, ingredient.unit, 1);
            return (
              <li key={ingredient.id} className="print-avoid-break flex gap-2 text-base">
                <span aria-hidden className="text-accent">
                  •
                </span>
                <span>
                  {measure.quantity !== null ? <strong>{formatQuantity(measure.quantity)}</strong> : null}
                  {measure.unit ? ` ${measure.unit}` : null}
                  {measure.quantity !== null || measure.unit ? " " : ""}
                  {ingredient.name}
                  {ingredient.note ? <span className="text-muted-foreground">, {ingredient.note}</span> : null}
                </span>
              </li>
            );
          })}
        </ul>
      </section>

      <section aria-label="Instructions">
        <h2 className="mb-3 font-display text-2xl font-semibold">Instructions</h2>
        <ol className="flex flex-col gap-3">
          {steps.map((step, i) => (
            <li key={step.id} className="print-avoid-break flex gap-3">
              <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-accent text-sm font-semibold text-accent-foreground">
                {i + 1}
              </span>
              <p className="pt-0.5 text-base leading-relaxed">{step.text}</p>
            </li>
          ))}
        </ol>
      </section>

      {recipe.notesMarkdown.trim() ? (
        <section className="border-t border-border pt-4">
          <h2 className="mb-3 font-display text-2xl font-semibold">Notes</h2>
          <MarkdownView markdown={stripLeadingHeading(recipe.notesMarkdown, "Notes")} />
        </section>
      ) : null}
    </article>
  );
}
