// Cart payment breakdown inside cart drawers, cart notifications and ajax
// carts: the "Cart drawer terms" app embed
// (../preorder/blocks/cart-drawer-terms.liquid). Optional, with its own
// budget in budget.mjs. Only that embed requests this file.
//
// Under each preorder line the theme has drawn, it states what is charged
// today, the balance and its date, the ship date and the preorder saving.
// It reads Shopify's cart and writes nothing: no cart change, no app
// request, no storage, and no theme element is altered except for the note
// it adds. Every amount is one Shopify stated, in the cart JSON or in the
// Liquid the embed rendered. An amount Shopify did not state is left out.
if (!customElements.get("prestockit-terms")) {
  const integer = Number.isSafeInteger;
  const amount = (n) => integer(n) && n >= 0;
  const day = /^\d{4}-\d\d-\d\d$/;
  // Line containers and cart containers of common themes. The merchant can
  // replace both lists in the embed's settings.
  const LINES =
    ".cart-item,.cart__item,.cart-drawer__item,.drawer__cart-item,.line-item,.mini-cart__item,.ajaxcart__product,[data-cart-item],[data-line-item],[data-line]";
  const SCOPES =
    "cart-drawer,cart-notification,cart-items,#CartDrawer,.cart-drawer,.drawer,.mini-cart,[data-cart-drawer],[data-cart-panel],form[action$='/cart']";
  const EVENTS =
    "prestockit:cart cart:updated cart:update cart:refresh cart:change cart:changed cart:build cart-updated ajaxCart:updated product:added";
  const NOTE = "prestockit-line-terms";
  const tidy = (list) => list.split(/[\s,]+/).filter(Boolean);
  customElements.define(
    "prestockit-terms",
    class extends HTMLElement {
      connectedCallback() {
        if (document.querySelector("prestockit-terms") !== this) return;
        const d = this.dataset;
        const root = d.root.replace(/\/?$/, "/") + "cart";
        const page = document;
        // Per-unit amounts Liquid printed: line key to [price, today, later].
        const ledger = new Map();
        const learn = (from) => {
          for (const { dataset: i } of from.querySelectorAll(
            "prestockit-terms i",
          ))
            ledger.set(i.k, [+i.p, +i.t, +i.l]);
        };
        learn(page);
        const made = new Set();
        const noteOf = new WeakMap();
        const seen = new WeakSet();
        let cart, timer, busy, again, asked, want;
        let counts = new Map();
        let recent = [];
        const all = (selector, from = page) => {
          try {
            return [...from.querySelectorAll(selector)];
          } catch {
            // A selector the merchant mistyped finds nothing.
            return [];
          }
        };
        const lineSelector = d.lines || LINES;
        const scopeSelector = d.scopes || SCOPES;
        // Outermost matches only: a theme may nest one line class in another.
        const candidates = () => {
          const nodes = all(lineSelector);
          return nodes.filter(
            (node) =>
              !nodes.some((o) => o !== node && o.contains(node)) &&
              !node.closest("template,prestockit-terms," + NOTE),
          );
        };
        const scopeOf = (node) => {
          let scope = page.body,
            up = node;
          try {
            while ((up = up.parentElement?.closest(scopeSelector))) scope = up;
          } catch {}
          return scope;
        };
        const plan = (line) => line.selling_plan_allocation?.selling_plan;
        // Only lines sold through a PreStockIt preorder plan.
        const ours = (line) =>
          plan(line) &&
          (line.properties?._preorder_plan == plan(line).id ||
            /^Preorder · ships \d{4}-\d\d-\d\d$/.test(plan(line).name));
        const deposit = (line) => /balance due/.test(plan(line).description);
        // What Shopify charges today and later for the whole line, or null
        // when Shopify has not stated both, or a discount changes the line.
        const charges = (line) => {
          const a = line.selling_plan_allocation;
          let today = a.checkout_charge_amount,
            later = a.remaining_balance_charge_amount;
          if (!amount(today) || !amount(later)) {
            const known = ledger.get(line.key);
            if (known?.[0] === a.price) [, today, later] = known;
          }
          const n = line.quantity;
          return amount(today) &&
            later > 0 &&
            today + later === a.price &&
            integer(n) &&
            n > 0 &&
            line.final_line_price === a.price * n
            ? [today * n, later * n]
            : null;
        };
        const saving = (line) => {
          const { price, compare_at_price: full } =
            line.selling_plan_allocation;
          const n = line.quantity;
          return "savings" in d &&
            amount(price) &&
            integer(full) &&
            full > price &&
            integer(n) &&
            n > 0
            ? (full - price) * n
            : 0;
        };
        const date = (iso) =>
          new Intl.DateTimeFormat(page.documentElement.lang || "en", {
            dateStyle: "medium",
            timeZone: "UTC",
          }).format(new Date(iso + "T12:00Z"));
        let fmt;
        const money = (n) =>
          fmt.format(
            n / 10 ** Math.max(2, fmt.resolvedOptions().maximumFractionDigits),
          );
        // The sentences for one line. Empty when there is nothing to state.
        const words = (line) => {
          const out = [];
          if (deposit(line)) {
            const paid = charges(line);
            const text = plan(line).description;
            const due = text.split("balance due ")[1]?.slice(0, 10);
            const when = day.test(due)
              ? (/balance at shipping/.test(text) ? d.ship : d.on) +
                " " +
                date(due)
              : "";
            if (paid)
              out.push(
                d.today + ": " + money(paid[0]),
                d.later + ": " + money(paid[1]) + (when && " (" + when + ")"),
              );
            else if (when) out.push(d.later + " " + when);
          }
          const eta =
            line.properties?.["Expected shipment"] ||
            (plan(line).name || "").slice(-10);
          if (day.test(eta)) out.push(d.ships + ": " + date(eta));
          const saved = saving(line);
          if (saved) out.push(d.saving + ": " + money(saved));
          return out;
        };
        const fill = (note, lines) => {
          const key = lines.join("\n");
          if (note._psikey === key) return;
          note._psikey = key;
          note.replaceChildren(
            ...lines.map((text) => {
              const row = page.createElement("span");
              row.textContent = text;
              return row;
            }),
          );
        };
        const create = () => {
          const note = page.createElement(NOTE);
          made.add(note);
          return note;
        };
        // Where the note goes inside a line: the merchant's selector, else
        // beside the product name, else the line itself.
        const slot = (node) => {
          let at =
            (d.slot && all(d.slot, node)[0]) ||
            (
              all('a[href*="/products/"]', node).find((a) =>
                a.textContent.trim(),
              ) || all("h2,h3,h4,[class*=name],[class*=title]", node)[0]
            )?.parentElement ||
            node;
          while (at !== node && /^(H\d|A|P|SPAN|STRONG)$/.test(at.tagName))
            at = at.parentElement;
          if (at.tagName === "TR") at = at.cells[at.cells.length > 1 ? 1 : 0];
          return at || node;
        };
        const paint = () => {
          const items = cart?.items || [];
          const live = new Set();
          const groups = new Map();
          for (const node of candidates()) {
            seen.add(node);
            const scope = scopeOf(node);
            if (!groups.has(scope)) groups.set(scope, []);
            groups.get(scope).push(node);
          }
          for (const [scope, nodes] of groups) {
            // A line is matched by its key in the theme's own markup. Else
            // its product title must be in the text, and it is taken by
            // position when the theme drew every line, or as the one line
            // with that title (of several, the one just added). A line
            // that cannot be matched gets no note.
            const pairs = nodes.map((node) => {
              const html = node.outerHTML;
              const hit = items.filter(
                ({ key }) =>
                  html.includes(key) || html.includes(encodeURIComponent(key)),
              );
              return hit.length === 1 ? hit[0] : hit.length ? 0 : null;
            });
            const keyed = pairs.some(Boolean);
            let today = 0,
              later = 0,
              saved = 0,
              unknown;
            nodes.forEach((node, index) => {
              let line = pairs[index];
              if (line === null && !keyed) {
                const text = node.textContent;
                let named = items.filter(
                  (l) => l.product_title && text.includes(l.product_title),
                );
                if (nodes.length === items.length)
                  named = named.filter((l) => l === items[index]);
                else if (named.length > 1)
                  named = named.filter((l) => recent.includes(l.key));
                if (named.length === 1) line = named[0];
              }
              if (!line || !ours(line)) return;
              const lines = words(line);
              if (!lines.length) return;
              const paid = deposit(line) && charges(line);
              if (paid) {
                today += paid[0];
                later += paid[1];
              } else if (deposit(line)) unknown = true;
              saved += saving(line);
              let note = noteOf.get(node);
              const target = slot(node);
              if (!note?.isConnected || note.parentElement !== target) {
                note?.remove();
                note = create();
                noteOf.set(node, note);
                target.append(note);
              }
              fill(note, lines);
              live.add(note);
            });
            // One summary above the checkout control of a cart container.
            // No totals unless every deposit line in it has stated amounts.
            if (!("summary" in d) || scope === page.body || unknown) continue;
            if (!later && !saved) continue;
            const button = all(
              "[name=checkout],a[href$='/checkout']",
              scope,
            ).find((b) => !b.closest(NOTE));
            if (!button) continue;
            const wrap = button.parentElement;
            const before =
              wrap === scope || wrap.tagName === "FORM" ? button : wrap;
            let note = noteOf.get(scope);
            if (!note?.isConnected || note.nextElementSibling !== before) {
              note?.remove();
              note = create();
              note.setAttribute("data-summary", "");
              noteOf.set(scope, note);
              before.before(note);
            }
            fill(note, [
              d.title,
              ...(later
                ? [d.today + ": " + money(today), d.later + ": " + money(later)]
                : []),
              ...(saved ? [d.saving + ": " + money(saved)] : []),
              ...(later ? [d.method] : []),
            ]);
            live.add(note);
          }
          for (const note of made)
            if (!live.has(note)) {
              note.remove();
              made.delete(note);
            }
        };
        const get = (path) =>
          fetch(path, {
            cache: "no-store",
            referrerPolicy: "no-referrer",
            mode: "same-origin",
            redirect: "error",
            signal: AbortSignal.timeout(8500),
          }).then((r) => {
            if (!r.ok) throw r;
            return r;
          });
        const load = async () => {
          if (busy) return (again = true);
          busy = true;
          want = false;
          try {
            const next = await (await get(root + ".js")).json();
            if (!Array.isArray(next.items)) throw next;
            fmt = new Intl.NumberFormat(page.documentElement.lang || "en", {
              style: "currency",
              currency: next.currency,
            });
            const mine = next.items.filter(ours);
            // The cart JSON is not documented to carry the two deposit
            // amounts. When a deposit line has none, read them from the
            // embed's own Liquid on a fresh cart page, once per cart state.
            const state = JSON.stringify(
              mine.map((l) => [l.key, l.selling_plan_allocation.price]),
            );
            if (
              state !== asked &&
              mine.some((l) => deposit(l) && !charges(l) && !l.total_discount)
            ) {
              asked = state;
              try {
                learn(
                  new DOMParser().parseFromString(
                    await (await get(root)).text(),
                    "text/html",
                  ),
                );
              } catch {}
            }
            // Lines added or increased since the last read: a cart
            // notification shows exactly those.
            const changed = next.items
              .filter((l) => !(counts.get(l.key) >= l.quantity))
              .map((l) => l.key);
            if (changed.length || !cart) recent = changed;
            counts = new Map(next.items.map((l) => [l.key, l.quantity]));
            cart = next;
          } catch {
            // An unreadable cart shows no terms rather than old ones.
            cart = null;
          } finally {
            busy = false;
          }
          if (!this.isConnected) return;
          if (again) {
            again = false;
            return load();
          }
          paint();
        };
        // One debounced pass. A cart event, or line markup not seen before,
        // means the cart may have changed: read it again before stating
        // anything beside it. Otherwise only put the notes back.
        const soon = () => {
          clearTimeout(timer);
          timer = setTimeout(
            () =>
              want || candidates().some((node) => !seen.has(node))
                ? load()
                : paint(),
            80,
          );
        };
        const reload = () => {
          want = true;
          soon();
        };
        const observer = new MutationObserver((records) => {
          // Ignore this script's own notes.
          if (
            !records.every(
              (r) =>
                r.target.closest?.(NOTE) ||
                [...r.addedNodes, ...r.removedNodes].every(
                  (n) => n.localName === NOTE,
                ),
            )
          )
            soon();
        });
        observer.observe(page.body, { childList: true, subtree: true });
        const events = [...tidy(EVENTS), ...tidy(d.events || "")];
        for (const name of events) addEventListener(name, reload, true);
        // Dawn-family themes publish cart changes on their own bus.
        let stop;
        try {
          stop = subscribe("cart-update", reload);
        } catch {}
        // Any script's cart write, seen without wrapping fetch.
        let network;
        try {
          network = new PerformanceObserver((list) => {
            if (
              list
                .getEntries()
                .some((e) => /\/cart\/(add|change|update|clear)/.test(e.name))
            )
              reload();
          });
          network.observe({ type: "resource" });
        } catch {}
        this._psistop = () => {
          clearTimeout(timer);
          observer.disconnect();
          network?.disconnect();
          for (const name of events) removeEventListener(name, reload, true);
          try {
            stop?.();
          } catch {}
          for (const note of made) note.remove();
          made.clear();
        };
        // Nothing to read on a page whose cart has no selling plan line:
        // wait for the first cart change instead.
        if (ledger.size) reload();
      }
      disconnectedCallback() {
        this._psistop?.();
      }
    },
  );
}
