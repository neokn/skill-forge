/** Overrides bun-types' generic `declare module "*.html"` (which types a
 * bare `.html` import as an `HTMLBundle`, Bun's full-app static-asset
 * bundling mode) for `generate_review.ts`'s own `with { type: "text" }`
 * import of `./viewer.html` -- see that file's import comment for why it
 * needs the raw template string instead.
 *
 * TS resolves ambient wildcard module declarations by picking the pattern
 * with the longest matching prefix/suffix against the literal specifier
 * text. `"*viewer.html"`'s suffix (`"viewer.html"`) is longer than
 * bun-types' `"*.html"` suffix (`".html"`), so this declaration wins for
 * the `"./viewer.html"` specifier without touching any other `.html`
 * import in the tree. */
declare module "*viewer.html" {
  const content: string;
  export default content;
}
