// Opt-in Online Store web component. Never writes a cart or edits a theme form.
import { productBadges, purchaseOptions } from "./index.js";

const words = {
  en: [
    "Preorder",
    "Preorder for selected variants",
    "Pay in full today. Estimated ship date",
    "Review this option",
  ],
  fr: [
    "Précommande",
    "Précommande pour certaines variantes",
    "Paiement intégral aujourd’hui. Expédition prévue le",
    "Voir cette option",
  ],
  es: [
    "Reserva",
    "Reserva para determinadas variantes",
    "Pago completo hoy. Envío previsto para el",
    "Ver esta opción",
  ],
};
const digits = /^[1-9]\d{0,23}$/;
const sameId = (raw, expected) =>
  (typeof raw === "string" || Number.isSafeInteger(raw)) &&
  String(raw) === expected;
const label = (value) =>
  typeof value === "string" && value.trim() && value.length <= 512;
function selection(card) {
  const product = card.getAttribute("product-id");
  const variant = card.getAttribute("variant-id");
  const plan = card.getAttribute("plan-id");
  const date = card.getAttribute("ship-date");
  const handle = card.getAttribute("handle");
  const root = window.Shopify?.routes?.root ?? "/";
  if (
    location.protocol !== "https:" ||
    typeof root !== "string" ||
    !/^\/(?:[a-z]{2,3}(?:-[a-z0-9]{2,8})*\/)?$/i.test(root) ||
    !digits.test(product) ||
    !digits.test(variant) ||
    !handle ||
    handle.length > 255 ||
    !/^[\p{L}\p{N}][\p{L}\p{N}_-]*$/u.test(handle) ||
    ((plan !== null || date !== null) &&
      (!digits.test(plan) || !/^\d{4}-\d\d-\d\d$/.test(date)))
  )
    return;
  const requested = card.closest("[lang]")?.lang?.toLowerCase().split("-")[0];
  const lang = Object.hasOwn(words, requested) ? requested : "en";
  const url = location.origin + root + "products/" + encodeURIComponent(handle);
  return { product, variant, handle, plan, date, lang, url };
}

async function readProduct(url) {
  const res = await fetch(url + ".js", {
    mode: "same-origin",
    credentials: "same-origin",
    redirect: "error",
    cache: "no-store",
    referrerPolicy: "no-referrer",
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(8500),
  });
  if (res.status === 200 && !res.redirected) return res.json();
}

// The proxy gives product coverage and variant terms independently. Shopify
// must also place this exact variant and selling plan on the linked product.
function matchProduct(data, item, option) {
  if (
    !data ||
    !sameId(data.id, item.product) ||
    data.handle !== item.handle ||
    !label(data.title) ||
    !Array.isArray(data.variants)
  )
    return;
  const variants = data.variants.filter((v) => sameId(v?.id, item.variant));
  const [variant] = variants;
  if (
    variants.length !== 1 ||
    !label(variant.title) ||
    variant.available !== true ||
    !Array.isArray(variant.selling_plan_allocations) ||
    variant.selling_plan_allocations.filter((row) =>
      sameId(row?.selling_plan_id, option.sellingPlanId),
    ).length !== 1
  )
    return;
  return variant.title === "Default Title"
    ? data.title
    : data.title + " · " + variant.title;
}

const waiting = [];
function enqueue(item) {
  return new Promise((resolve) => {
    if (!waiting.length)
      queueMicrotask(() => {
        while (waiting.length) void batch(waiting.splice(0, 25));
      });
    waiting.push({ ...item, resolve });
  });
}
function stamp(rows) {
  const now = performance.now();
  return rows.map((row) => ({ ...row, until: now + row.validForMs }));
}
async function batch(items) {
  const ids = (key) => [...new Set(items.map((item) => item[key]))];
  try {
    const [badges, options] = await Promise.all([
      productBadges(ids("product")).then(stamp),
      purchaseOptions(ids("variant")).then(stamp),
    ]);
    const products = new Map();
    for (const item of items) {
      const badge = badges.find((b) => b.productId === item.product);
      const option = options.find((o) => o.variantId === item.variant);
      if (
        !badge ||
        option?.mode !== "preorder" ||
        (item.plan !== null &&
          (item.plan !== option.sellingPlanId ||
            item.date !== option.expectedShipDate))
      ) {
        item.resolve();
        continue;
      }
      const until = Math.min(badge.until, option.until);
      if (!products.has(item.url))
        products.set(item.url, readProduct(item.url));
      products
        .get(item.url)
        .then((data) => {
          const title = matchProduct(data, item, option);
          item.resolve(
            title && {
              title,
              until,
              coverage: badge.coverage,
              date: option.expectedShipDate,
            },
          );
        })
        .catch(() => item.resolve());
    }
  } catch {
    for (const item of items) item.resolve();
  }
}

export class PreStockItCard extends HTMLElement {
  static observedAttributes = [
    "product-id",
    "variant-id",
    "handle",
    "plan-id",
    "ship-date",
    "lang",
    "hidden",
  ];
  #generation = 0;
  #expire;
  #renew;
  // One callback per visible group allows one SDK batch, even on grids.
  static #view =
    window.IntersectionObserver &&
    new window.IntersectionObserver((entries) => {
      for (const { target, isIntersecting } of entries) {
        if (target.isConnected && target.#visible !== isIntersecting) {
          target.#visible = isIntersecting;
          target.#reset();
        }
      }
    });
  #visible = !PreStockItCard.#view;
  #link = document.createElement("a");
  constructor() {
    super();
    const style = document.createElement("style");
    style.textContent = `:host{display:block;min-width:0}:host([hidden]){display:none}
      a{display:block;padding:.65em;min-height:44px;box-sizing:border-box;line-height:1.5;
      border-inline-start:.2em solid;overflow-wrap:anywhere;text-decoration:none;color:inherit}
      a:focus-visible{outline:2px solid;outline-offset:2px}a>*{display:block}u{text-underline-offset:.2em}`;
    this.attachShadow({ mode: "open" }).append(style);
    this.#link.target = "_self";
    this.#link.rel = "noreferrer";
    this.#link.setAttribute("part", "link");
  }
  connectedCallback() {
    document.addEventListener("visibilitychange", this.#reset);
    window.addEventListener("pagehide", this.#clear);
    window.addEventListener("pageshow", this.#restore);
    PreStockItCard.#view?.observe(this);
    this.#reset();
  }
  disconnectedCallback() {
    document.removeEventListener("visibilitychange", this.#reset);
    window.removeEventListener("pagehide", this.#clear);
    window.removeEventListener("pageshow", this.#restore);
    PreStockItCard.#view?.unobserve(this);
    this.#visible = !PreStockItCard.#view;
    this.#clear();
  }
  attributeChangedCallback(_, before, after) {
    if (before !== after) this.#reset();
  }
  #restore = (event) => {
    if (event.persisted) this.#reset();
  };
  #clear = () => {
    ++this.#generation;
    clearTimeout(this.#expire);
    clearTimeout(this.#renew);
    this.#link.remove();
  };
  #reset = () => {
    void this.refresh();
  };
  async refresh() {
    this.#clear();
    return this.#check();
  }
  async #check() {
    const token = ++this.#generation;
    // Coalesce synchronous attribute changes and skip detached or hidden cards.
    await Promise.resolve();
    if (
      token !== this.#generation ||
      !this.isConnected ||
      document.hidden ||
      this.hidden ||
      !this.#visible ||
      this.closest("a,button,[role=link],[role=button]")
    )
      return false;
    const item = selection(this);
    const offer = item && (await enqueue(item));
    if (token !== this.#generation) return false;
    if (!offer || offer.until <= performance.now()) {
      this.#clear();
      return false;
    }
    const [all, some, terms, action] = words[item.lang];
    const time = document.createElement("time");
    time.dateTime = offer.date;
    time.textContent = new Intl.DateTimeFormat(item.lang, {
      dateStyle: "long",
      timeZone: "UTC",
    }).format(new Date(offer.date + "T12:00Z"));
    const badge = document.createElement("strong");
    badge.textContent = offer.coverage === "some" ? some : all;
    const name = document.createElement("bdi");
    name.textContent = offer.title;
    const detail = document.createElement("span");
    detail.append(terms + " ", time);
    const cta = document.createElement("u");
    cta.textContent = action;
    const link = this.#link;
    link.lang = item.lang;
    link.href = item.url + "?variant=" + item.variant;
    link.replaceChildren(badge, name, detail, cta);
    const ttl = Math.floor(offer.until - performance.now());
    if (ttl <= 0) {
      this.#clear();
      return false;
    }
    if (!link.isConnected) this.shadowRoot.append(link);
    clearTimeout(this.#expire);
    this.#expire = setTimeout(this.#clear, ttl);
    // Keep the focused link mounted during early renewal. The hard expiry
    // remains armed and invalidates any late response.
    if (ttl > 20000) this.#renew = setTimeout(() => void this.#check(), 20000);
    return true;
  }
}
if (!customElements.get("prestockit-card"))
  customElements.define("prestockit-card", PreStockItCard);
