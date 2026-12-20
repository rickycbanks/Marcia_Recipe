import { describe, expect, it } from "vitest";
import { extractRecipeImageCandidates, extractRecipeImageUrls } from "@/lib/imports/recipeImage";

const PAGE_URL = "https://recipes.example.com/posts/pancakes";

describe("extractRecipeImageCandidates priority", () => {
  it("prefers the JSON-LD Recipe image and picks the largest array entry", () => {
    const jsonLd = {
      "@context": "https://schema.org",
      "@type": "Recipe",
      name: "Pancakes",
      image: [
        "https://cdn.example.com/pancakes-150x150.jpg",
        {
          "@type": "ImageObject",
          url: "https://cdn.example.com/pancakes-800x600.jpg",
          width: 800,
          height: 600,
        },
        {
          "@type": "ImageObject",
          url: "https://cdn.example.com/pancakes-1200x900.jpg",
          width: "1200",
          height: "900",
        },
      ],
      recipeIngredient: ["1 cup flour"],
      recipeInstructions: ["Mix and cook."],
    };
    const html = `
      <script type="application/ld+json">${JSON.stringify(jsonLd)}</script>
      <meta property="og:image" content="https://cdn.example.com/og.jpg">
      <img src="https://cdn.example.com/recipe.jpg" width="1200" height="900" alt="Recipe photo">
    `;

    const candidates = extractRecipeImageCandidates(html, PAGE_URL);

    expect(candidates[0]).toMatchObject({
      url: "https://cdn.example.com/pancakes-1200x900.jpg",
      source: "json-ld",
      width: 1200,
      height: 900,
    });
    // Remaining JSON-LD entries keep resolution order ahead of lower-priority sources.
    expect(candidates[1]?.url).toBe("https://cdn.example.com/pancakes-800x600.jpg");
    expect(candidates.some((candidate) => candidate.source === "og")).toBe(true);
    expect(candidates.some((candidate) => candidate.source === "img")).toBe(true);
  });

  it("handles a JSON-LD @graph with an array of Recipe nodes", () => {
    const jsonLd = {
      "@context": "https://schema.org",
      "@graph": [
        { "@type": "WebPage", name: "Blog" },
        {
          "@type": "Recipe",
          name: "Soup",
          image: { "@type": "ImageObject", contentUrl: "/media/soup.jpg", width: 1600, height: 900 },
          recipeIngredient: ["1 carrot"],
          recipeInstructions: ["Boil."],
        },
      ],
    };
    const html = `<script type="application/ld+json">${JSON.stringify(jsonLd)}</script>`;

    expect(extractRecipeImageUrls(html, PAGE_URL)).toEqual(["https://recipes.example.com/media/soup.jpg"]);
  });
});

describe("extractRecipeImageCandidates metadata", () => {
  it("uses og:image then twitter:image / twitter:image:src, resolving relative URLs", () => {
    const html = `
      <meta property="og:image" content="/images/hero.jpg">
      <meta name="twitter:image" content="https://cdn.example.com/twitter.jpg">
      <meta name="twitter:image:src" content="//cdn.example.com/twitter-src.jpg">
    `;

    const candidates = extractRecipeImageCandidates(html, PAGE_URL);

    expect(candidates).toEqual([
      { url: "https://recipes.example.com/images/hero.jpg", source: "og", width: undefined, height: undefined },
      { url: "https://cdn.example.com/twitter.jpg", source: "twitter", width: undefined, height: undefined },
      { url: "https://cdn.example.com/twitter-src.jpg", source: "twitter", width: undefined, height: undefined },
    ]);
  });
});

describe("extractRecipeImageCandidates <img> fallback", () => {
  it("skips logos, icons, data URIs and tiny images, and resolves relative/protocol-relative URLs", () => {
    const html = `
      <header><img src="/logo.png" width="600" height="200" alt="Site logo"></header>
      <nav><img src="/images/share.png" width="800" height="600" alt="Share"></nav>
      <article>
        <img class="rating-icon" src="/images/star.png" width="24" height="24" alt="Rating icon">
        <img src="data:image/png;base64,AAAAAAAA" width="1200" height="900" alt="Inline placeholder">
        <img src="photos/pancakes.jpg" width="1600" height="1200" alt="Fluffy pancakes recipe photo">
        <img src="//cdn.example.com/food/dinner.jpg" width="900" height="700" alt="Dinner dish">
        <img src="/images/logo-badge.svg" width="800" height="600" alt="Badge">
      </article>
    `;

    const candidates = extractRecipeImageCandidates(html, "https://recipes.example.com/posts/pancakes/index.html");
    const urls = candidates.map((candidate) => candidate.url);

    expect(urls).toContain("https://recipes.example.com/posts/pancakes/photos/pancakes.jpg");
    expect(urls).toContain("https://cdn.example.com/food/dinner.jpg");
    expect(urls.some((url) => url.includes("logo"))).toBe(false);
    expect(urls.some((url) => url.includes("share"))).toBe(false);
    expect(urls.some((url) => url.includes("data:"))).toBe(false);
    expect(urls.some((url) => url.includes("star"))).toBe(false);
    expect(urls.some((url) => url.includes(".svg"))).toBe(false);
  });

  it("prefers lazy-load / srcset image sources and recipe hints", () => {
    const html = `
      <article>
        <img src="/images/placeholder.gif" data-src="/images/recipe-real.jpg" alt="Homemade pizza">
        <img srcset="/images/pizza-300x200.jpg 300w, /images/pizza-1200x800.jpg 1200w" src="/images/pizza-300x200.jpg" alt="Pizza">
      </article>
    `;

    const urls = extractRecipeImageUrls(html, PAGE_URL);

    expect(urls).toContain("https://recipes.example.com/images/recipe-real.jpg");
    expect(urls).toContain("https://recipes.example.com/images/pizza-1200x800.jpg");
    expect(urls).not.toContain("https://recipes.example.com/images/placeholder.gif");
  });
});
