/** @jsxImportSource preact */
import "@shopify/ui-extensions/preact";
import { render } from "preact";
import { useState } from "preact/hooks";
import { Flow } from "./Flow.jsx";

// Opened from the home tile: staff first find the variant.
export default function modal() {
  render(<Picker />, document.body);
}

function Picker() {
  const t = shopify.i18n.translate;
  const [query, setQuery] = useState(""),
    [results, setResults] = useState(null),
    [busy, setBusy] = useState(false),
    [variant, setVariant] = useState(null);
  async function search() {
    if (busy || !query.trim()) return;
    setBusy(true);
    try {
      const found = await shopify.productSearch.searchProducts({
        queryString: query.trim(),
        first: 10,
      });
      setResults(
        found.items.flatMap((product) =>
          product.variants.slice(0, 20).map((entry) => ({
            id: entry.id,
            label: entry.displayName || product.title,
          })),
        ),
      );
    } catch {
      setResults([]);
    } finally {
      setBusy(false);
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
              onInput={(event) => setQuery(event.currentTarget.value ?? "")}
            />
            <s-button variant="primary" disabled={busy} onClick={search}>
              {t("search.action")}
            </s-button>
            {results && !results.length ? (
              <s-text>{t("search.empty")}</s-text>
            ) : null}
            {(results ?? []).map((entry) => (
              <s-button key={entry.id} onClick={() => setVariant(entry.id)}>
                {entry.label}
              </s-button>
            ))}
          </s-stack>
        )}
      </s-scroll-box>
    </s-page>
  );
}
