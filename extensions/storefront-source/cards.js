// Collection and featured-product badges are opt-in. The optional quick-add route only opens a product.
// Keep one observer and a single batched status request across all cards.
if (window.IntersectionObserver && !customElements.get("prestockit-cards")) {
  const owners = new Set();
  const cards = new Map();
  const visible = new Set();
  const cache = new Map();
  const digits = /^[1-9]\d{0,23}$/;
  let mountTimer, tickTimer, pending, view, config;
  const selector = "a,product-card,.grid__item,#product-grid";
  const changes = new MutationObserver((records) => {
    if (
      records.some(
        (r) =>
          (r.type === "attributes" && r.target.matches("a,product-card,ul")) ||
          [...r.removedNodes, ...r.addedNodes].some(
            (n) => n.matches?.(selector) || n.querySelector?.(selector),
          ),
      )
    )
      reset();
  });

  function reset() {
    clearTimeout(mountTimer);
    clearTimeout(tickTimer);
    changes.disconnect();
    view?.disconnect();
    pending?.abort();
    view = pending = null;
    for (const { label } of cards.values()) {
      label.hidden = true;
      if (label.hasAttribute("data-prestockit-card")) label.remove();
    }
    cards.clear();
    visible.clear();
    cache.clear();
    if (owners.size && !document.hidden) mountTimer = setTimeout(mount, 75);
  }

  const productLink = (link) =>
    link?.origin === location.origin &&
    /\/products\/[^/]+\/?$/.test(link.pathname);
  function only(parent, selector) {
    const nodes = parent.querySelectorAll(selector);
    return nodes.length === 1 && nodes[0];
  }

  function dawn() {
    const root = only(document, "#ProductGridContainer");
    if (!root || owners.size !== 1) return;
    const grid = only(root, "ul#product-grid.product-grid[data-id]");
    if (!grid) return root;
    const legacy = new URLSearchParams(config.legacy);
    const prefix = "CardLink-" + grid.dataset.id + "-";
    const rows = grid.querySelectorAll(":scope > li.grid__item");
    if (!grid.dataset.id || rows.length > 250) return root;
    for (const card of rows) {
      const link = only(
        card,
        '.card__information > .card__heading > a[id^="CardLink-"][href], .card-wrapper :is(.card__text,.card-information__text) > a.full-unstyled-link[href]',
      );
      if (!productLink(link)) continue;
      const id = link.id.startsWith(prefix)
        ? link.id.slice(prefix.length)
        : !link.id && legacy.get(link.pathname.split("/").pop());
      if (!digits.test(id) || link.closest("form,dialog")) continue;
      const label = document.createElement("span");
      label.hidden = true;
      label.setAttribute("data-prestockit-card", "");
      link.parentElement.after(label);
      cards.set(card, { id, label, link });
    }
    return root;
  }

  function mount() {
    const blocks = [...owners];
    config = blocks[0]?.dataset;
    if (
      !config ||
      blocks.length > 250 ||
      (config.collection !== "all" && !digits.test(config.collection)) ||
      !config.partial ||
      !config.full ||
      !/^\/(apps|a|tools|community)\/[a-z0-9_-]+(\/f\/markets\/c\/[A-Z]{2})?$/i.test(
        config.proxy,
      ) ||
      blocks.some((o) =>
        ["proxy", "redirect", "layout", "collection"].some(
          (key) => o.dataset[key] !== config[key],
        ),
      )
    )
      return;
    const root = config.layout === "dawn" && dawn();
    if (config.layout === "horizon") {
      for (const label of blocks) {
        const card = label.closest("product-card[data-product-id]");
        if (
          !card ||
          only(card, "prestockit-cards") !== label ||
          !label.closest(".product-card__content") ||
          label.closest("a,form,dialog")
        )
          continue;
        const link = only(card, ":scope > a.product-card__link[href]");
        const id = card.dataset.productId;
        if (productLink(link) && digits.test(id))
          cards.set(card, { id, label, link });
      }
    }

    if (config.layout === "featured") {
      // Observe the app-owned product link. No parent form or quick add
      // can match this entry, even when the section contains a product form.
      for (const label of blocks) {
        const link = label.parentElement;
        const id = link?.dataset.productId;
        if (
          digits.test(id) &&
          productLink(link) &&
          link.getAttribute("href") === label.dataset.url
        )
          cards.set(link, { id, label });
      }
    }
    const options = {
      subtree: true,
      childList: true,
      attributeFilter: ["href", "id", "data-id", "data-product-id"],
    };
    if (root) changes.observe(root, options);
    view = new IntersectionObserver((entries, observer) => {
      if (observer !== view) return;
      for (const e of entries) {
        const row = cards.get(e.target);
        if (!row) continue;
        if (e.isIntersecting) visible.add(e.target);
        else {
          visible.delete(e.target);
          row.label.hidden = true;
        }
      }
      tick();
    });
    for (const card of cards.keys()) {
      if (!root) changes.observe(card, options);
      view.observe(card);
    }
  }

  function tick() {
    clearTimeout(tickTimer);
    if (document.hidden || !visible.size) return;
    const now = performance.now();
    const ids = new Set();
    let wake = now + 30000;
    for (const card of visible) {
      const { id, label } = cards.get(card);
      if (!card.isConnected || !label.isConnected) continue;
      const item = cache.get(id);
      const text = item?.until > now && item.text;
      if (text) {
        if (label.textContent !== text) label.textContent = text;
        wake = Math.min(wake, item.until);
      }
      label.hidden = !text;
      if (item?.next > now) wake = Math.min(wake, item.next);
      else if (ids.size < 25) ids.add(id);
    }
    tickTimer = setTimeout(tick, Math.max(1, wake - now));
    if (!pending && ids.size) lookup([...ids], now);
  }

  async function lookup(products, start) {
    const controller = (pending = new AbortController());
    const timeout = setTimeout(() => controller.abort(), 6000);
    const next = start + 30000;
    for (const id of products) cache.set(id, { next });
    try {
      const result = await fetch(config.proxy + "/badges", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({ version: 2, products }),
        signal: controller.signal,
        cache: "no-store",
        referrerPolicy: "no-referrer",
        redirect: "error",
        mode: "same-origin",
      });
      if (!result.ok) return;
      const { serverNow, badges } = await result.json();
      if (
        pending !== controller ||
        controller.signal.aborted ||
        !Number.isSafeInteger(serverNow) ||
        serverNow <= 0 ||
        !Array.isArray(badges) ||
        badges.length > products.length
      )
        return;
      const checked = new Map();
      for (const { product, partial, ends } of badges) {
        if (
          !products.includes(product) ||
          checked.has(product) ||
          typeof partial !== "boolean" ||
          !Number.isSafeInteger(ends) ||
          ends <= serverNow
        )
          return;
        checked.set(product, {
          text: partial ? config.partial : config.full,
          until: Math.min(next, start + (ends - serverNow)),
          next,
        });
      }
      for (const [id, item] of checked) cache.set(id, item);
    } catch {
      // Omit unverified badges and leave the purchase experience to the theme.
    } finally {
      clearTimeout(timeout);
      if (pending === controller) {
        pending = null;
        tick();
      }
    }
  }
  // Never issue a purchase from a badge. When explicitly opted in, direct
  // add forms in a recognized, verified card open its native product page.
  function select(e) {
    if (config?.redirect !== "true" || e.defaultPrevented) return;
    const form =
      e.type === "submit"
        ? e.target
        : e.target.closest?.("button:not([type]),[type=submit]")?.form;
    const card = form?.closest("li.grid__item,product-card");
    const row = cards.get(card);
    if (
      !row ||
      row.label.hidden ||
      !visible.has(card) ||
      !(cache.get(row.id)?.until > performance.now()) ||
      !productLink(row.link)
    )
      return;
    const target = new URL(form.action);
    if (
      target.origin !== location.origin ||
      !/\/cart\/add(?:\.js)?\/?$/.test(target.pathname)
    )
      return;
    const url = new URL(row.link.href);
    const variant = form.elements.namedItem("id")?.value;
    if (!digits.test(variant) || form.elements.namedItem("selling_plan"))
      return;
    url.searchParams.set("variant", variant);
    e.preventDefault();
    e.stopImmediatePropagation();
    location.assign(url);
  }
  function events(method) {
    document[method]("click", select, true);
    document[method]("submit", select, true);
    document[method]("visibilitychange", reset);
    document[method]("shopify:section:load", reset);
    window[method]("pageshow", reset);
  }
  customElements.define(
    "prestockit-cards",
    class extends HTMLElement {
      connectedCallback() {
        if (!owners.size) events("addEventListener");
        owners.add(this);
        reset();
      }
      disconnectedCallback() {
        owners.delete(this);
        if (!owners.size) events("removeEventListener");
        reset();
      }
    },
  );
}
