// Optional bridge from a theme's existing variant field to the verified card.
// Only simple hooks can be configured. Never inspect text or customer fields.
import { PreStockItCard } from "./card.js";

const hook = /^(?:[.#][A-Za-z_][\w-]{0,95}|\[data-[a-z][a-z0-9_-]{0,90}\])$/;
const native = /^(?:select|input)\[name=(?:id|"id"|'id')\]$/;
const digits = /^[1-9]\d{0,23}$/;
const blocked =
  'a,button,label,summary,[role="link"],[role="button"],[contenteditable],[inert],[hidden],[aria-hidden="true"],details:not([open])';

function source(picker) {
  const area = picker.getAttribute("product-area");
  const variant = picker.getAttribute("variant-selector");
  if (
    !area ||
    !hook.test(area) ||
    !variant ||
    !(hook.test(variant) || native.test(variant)) ||
    picker.getRootNode() !== document ||
    picker.closest(blocked) ||
    picker.matches("[variant-id],[plan-id],[ship-date]") ||
    customElements.get("prestockit-card") !== PreStockItCard
  )
    return;
  const root = picker.parentElement?.closest(area);
  if (
    !root ||
    root.matches("html,body,head") ||
    root.parentElement?.closest(area) ||
    (area.startsWith("#") && document.querySelectorAll(area).length !== 1) ||
    root.querySelectorAll("prestockit-picker,prestockit-card").length !== 1
  )
    return;

  // Resolve the exact Shopify controls in this product only. A second mobile
  // form or an external id field can disagree with what the buyer sees.
  const matches = [...root.querySelectorAll(variant)];
  const fields = root.querySelectorAll('[name="id"]');
  if (
    !matches.length ||
    matches.length !== fields.length ||
    matches.some((field, i) => field !== fields[i]) ||
    (variant.startsWith("#") && document.querySelectorAll(variant).length !== 1)
  )
    return;
  const first = matches[0];
  const form = first.form;
  if (
    matches.some(
      (field) => field.form !== form || (field.hasAttribute("form") && !form),
    ) ||
    (form &&
      (!root.contains(form) ||
        [...form.elements].filter((field) => field.name === "id").length !==
          matches.length))
  )
    return;
  let field;
  if (matches.length === 1 && first instanceof window.HTMLSelectElement) {
    const chosen = first.selectedOptions;
    if (
      first.multiple ||
      chosen.length !== 1 ||
      !chosen[0].hasAttribute("value") ||
      chosen[0].matches(":disabled") ||
      chosen[0].closest("optgroup[disabled]")
    )
      return;
    field = first;
  } else if (
    matches.length === 1 &&
    first instanceof window.HTMLInputElement &&
    first.type === "hidden"
  )
    field = first;
  else if (
    form &&
    matches.every(
      (el) => el instanceof window.HTMLInputElement && el.type === "radio",
    )
  ) {
    const selected = matches.filter((el) => el.checked);
    if (
      selected.length !== 1 ||
      new Set(matches.map((el) => el.value)).size !== matches.length
    )
      return;
    field = selected[0];
  }
  if (field && !field.matches(":disabled") && digits.test(field.value))
    return field;
}

const members = new Map();
const sync = () => {
  for (const update of members.values()) update();
};
const change = (event) => {
  if (event.target?.name === "id") sync();
};
const reset = () => queueMicrotask(sync);
// Themes often replace a product section or update the hidden input in place.
// A single observer handles both and sees controls linked by the form attribute.
// No attribute history or input data is retained.
const watcher = new window.MutationObserver(sync);
function watch() {
  if (!members.size) {
    watcher.disconnect();
    document.removeEventListener("change", change, true);
    document.removeEventListener("input", change, true);
    document.removeEventListener("reset", reset, true);
    return;
  }
  const names = new Set([
    "id",
    "hidden",
    "aria-hidden",
    "inert",
    "open",
    "role",
    "contenteditable",
    "lang",
    "disabled",
    "type",
    "name",
    "value",
    "multiple",
    "selected",
    "checked",
    "form",
  ]);
  for (const picker of members.keys()) {
    for (const key of ["product-area", "variant-selector"]) {
      const value = picker.getAttribute(key);
      if (!value || !hook.test(value)) continue;
      if (value.startsWith(".")) names.add("class");
      if (value.startsWith("[")) names.add(value.slice(1, -1));
    }
  }
  watcher.observe(document, {
    childList: true,
    subtree: true,
    attributeFilter: [...names],
  });
  document.addEventListener("change", change, true);
  document.addEventListener("input", change, true);
  document.addEventListener("reset", reset, true);
}

export class PreStockItPicker extends HTMLElement {
  static observedAttributes = [
    "product-area",
    "variant-selector",
    "product-id",
    "handle",
    "lang",
    "hidden",
    "variant-id",
    "plan-id",
    "ship-date",
  ];
  #field;
  #card;
  // A script can assign select.value without dispatching a change. Recheck
  // the selection when a lookup renders and before navigating our own link.
  #display = new window.MutationObserver(() => {
    if (this.#card?.shadowRoot.querySelector("a")) this.#update();
  });
  constructor() {
    super();
    const style = document.createElement("style");
    style.textContent =
      ":host{display:block;min-width:0}:host([hidden]){display:none}";
    this.attachShadow({ mode: "open" }).append(style);
    const current = (event) => {
      const card = this.#card;
      if (
        !card ||
        event.target !== card ||
        !this.#current(card, card.getAttribute("variant-id"))
      )
        event.preventDefault();
    };
    for (const type of ["click", "auxclick", "contextmenu"])
      this.shadowRoot.addEventListener(type, current, true);
  }
  connectedCallback() {
    members.set(this, this.#update);
    watch();
    this.#update();
  }
  disconnectedCallback() {
    members.delete(this);
    watch();
    this.#clear();
  }
  attributeChangedCallback(name, before, after) {
    if (!this.isConnected || before === after) return;
    if (name === "product-area" || name === "variant-selector") watch();
    this.#update();
  }
  #clear() {
    this.#display.disconnect();
    this.#card?.remove();
    this.#card = undefined;
    this.#field = undefined;
  }
  #update = () => {
    const field = this.isConnected && source(this);
    if (!field) {
      this.#clear();
      return;
    }
    if (this.#field !== field) this.#clear();
    this.#field = field;
    const card = (this.#card ??= document.createElement("prestockit-card"));
    const attrs = {
      "product-id": this.getAttribute("product-id") ?? "",
      handle: this.getAttribute("handle") ?? "",
      lang: this.closest("[lang]")?.lang ?? "",
      "variant-id": field.value,
    };
    for (const [name, value] of Object.entries(attrs))
      if (card.getAttribute(name) !== value) card.setAttribute(name, value);
    if (!card.isConnected) {
      card.setAttribute("exportparts", "link");
      this.#display.observe(card.shadowRoot, {
        childList: true,
        subtree: true,
      });
      this.shadowRoot.append(card);
    }
  };
  #current(card, variant) {
    this.#update();
    return (
      this.#card === card &&
      card.getAttribute("variant-id") === variant &&
      !!card.shadowRoot.querySelector("a")
    );
  }
  async refresh() {
    this.#update();
    const card = this.#card;
    if (!card) return false;
    const variant = card.getAttribute("variant-id");
    return (await card.refresh()) && this.#current(card, variant);
  }
}
if (!customElements.get("prestockit-picker"))
  customElements.define("prestockit-picker", PreStockItPicker);
