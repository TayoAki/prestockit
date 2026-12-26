/** @jsxImportSource preact */
import "@shopify/ui-extensions/preact";
import { render } from "preact";
import { useRef, useState } from "preact/hooks";
import { Flow } from "./Flow.jsx";

// Opened from the home tile: staff first find the variant.
export default function modal() {
  render(<Picker />, document.body);
}

function Picker() {
  const t = shopify.i18n.translate;
  const generation = useRef(0);
  const [failed, setFailed] = useState(false);
  const [shown, setShown] = useState(20);
  const [query, setQuery] = useState(""),
    [results, setResults] = useState(null),
    // Cursor of the next page, or null when there is none (PaginatedResult
    // of the Product Search API: items, hasNextPage, lastCursor).
    [next, setNext] = useState(null),
    [busy, setBusy] = useState(false),
    [variant, setVariant] = useState(null);
  /** @param {string | null} after */
  async function search(after) {
    if (busy || !query.trim()) return;
    const revision = ++generation.current;
    setBusy(true);
    setFailed(false);
    try {
      const found = await shopify.productSearch.searchProducts({
        queryString: query.trim(),
        first: 10,
        afterCursor: after ?? undefined,
      });
      if (revision !== generation.current) return;
      const page = found.items.flatMap((product) =>
        product.variants.map((entry) => ({
          id: entry.id,
          label: entry.displayName || product.title,
        })),
      );
      setResults(after ? [...(results ?? []), ...page] : page);
      setShown(after ? (results?.length ?? 0) + 20 : 20);
      setNext(found.hasNextPage && found.lastCursor ? found.lastCursor : null);
    } catch {
      if (revision !== generation.current) return;
      setFailed(true);
    } finally {
      if (revision === generation.current) setBusy(false);
    }
  }
  return (
    <s-page heading={t("name")}>
      <s-scroll-box>
        {variant ? (
          <s-stack gap="base">
            <s-button onClick={() => setVariant(null)}>{t("back")}</s-button>
            <Flow api={shopify} variant={variant} />
          </s-stack>
        ) : (
          <s-stack gap="base">
            <s-search-field
              placeholder={t("search.placeholder")}
              value={query}
              onInput={(event) => {
                generation.current++;
                setQuery(event.currentTarget.value ?? "");
                setResults(null);
                setFailed(false);
                setBusy(false);
                // A cursor belongs to the text it was returned for.
                setNext(null);
              }}
            />
            <s-button
              variant="primary"
              disabled={busy}
              onClick={() => search(null)}
            >
              {t("search.action")}
            </s-button>
            {failed ? (
              <s-banner tone="critical" heading={t("error.offline")} />
            ) : null}
            {!failed && results && !results.length ? (
              <s-text>{t("search.empty")}</s-text>
            ) : null}
            {(results ?? []).slice(0, shown).map((entry) => (
              <s-button key={entry.id} onClick={() => setVariant(entry.id)}>
                {entry.label}
              </s-button>
            ))}
            {(results?.length ?? 0) > shown ? (
              <s-button disabled={busy} onClick={() => setShown(shown + 20)}>
                {t("search.more")}
              </s-button>
            ) : next ? (
              <s-button disabled={busy} onClick={() => search(next)}>
                {t("search.more")}
              </s-button>
            ) : null}
          </s-stack>
        )}
      </s-scroll-box>
    </s-page>
  );
}
