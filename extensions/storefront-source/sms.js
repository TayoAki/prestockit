// Restock alerts by text message: the "Restock text alerts" block
// (../preorder/blocks/sms-signup.liquid). Optional, with its own budget in
// budget.mjs. The block's loader requests this file only when the store has
// text messages switched on, so no block schema loads it.
// It is independent of stock.js: it reads nothing from and writes nothing
// to the Preorder block, the cart, storage or cookies. The number is sent
// once, to the app proxy, and is not kept in the page afterwards.
if (!customElements.get("prestockit-sms")) {
  // The block's loader has already asked the app for this page's answer.
  // Reuse it. Without the loader the script asks for itself.
  const configs = (window.PreStockItSms ||= new Map());
  customElements.define(
    "prestockit-sms",
    class extends HTMLElement {
      connectedCallback() {
        const form = (this._psiform = this.querySelector("form"));
        if (!form) return;
        this._psiout = new Set(
          (this.dataset.out || "").split(/\s+/).filter(Boolean),
        );
        form.onsubmit = (event) => {
          event.preventDefault();
          this._psisend();
        };
        // Themes that swap the variant without re-rendering this section.
        this._psiwatch = () => setTimeout(() => this._psishow(), 0);
        document.addEventListener("change", this._psiwatch);
        addEventListener("popstate", this._psiwatch);
        this._psishow();
      }
      disconnectedCallback() {
        document.removeEventListener("change", this._psiwatch);
        removeEventListener("popstate", this._psiwatch);
      }
      // The variant the buyer is looking at: the address, then the product
      // form in this section, then what Liquid rendered.
      _psivariant() {
        const fromUrl = new URLSearchParams(location.search).get("variant");
        const section =
          this.closest(".shopify-section") ||
          document.getElementById("shopify-section-" + this.dataset.section);
        const field = section?.querySelector(
          'form[action*="/cart/add"] [name=id]',
        );
        const id = fromUrl || field?.value || this.dataset.selected || "";
        return /^[1-9]\d{0,23}$/.test(id) ? id : "";
      }
      async _psishow() {
        const id = this._psivariant();
        if (!id || !this._psiout.has(id)) {
          this.hidden = true;
          return;
        }
        const proxy = this.dataset.proxy || "/apps/stock-options";
        if (!configs.has(proxy))
          configs.set(
            proxy,
            fetch(proxy + "/f/sms/config", {
              headers: { Accept: "application/json" },
            })
              .then((response) => (response.ok ? response.json() : {}))
              .catch(() => ({})),
          );
        const config = await configs.get(proxy);
        // Stay hidden unless the store has text messages on and this page
        // shows the consent wording the server expects.
        this.hidden = !(
          config.enabled === true &&
          config.consent === this.dataset.consent &&
          id === this._psivariant()
        );
        // The separate marketing box (features/klaviyo) stays hidden unless
        // the store collects that consent with the wording this page shows.
        const label = this.querySelector("[data-marketing-label]");
        if (label && !this.hidden && !this._psiasked) {
          this._psiasked = 1;
          fetch(proxy + "/f/klaviyo/sms/config")
            .then((response) => response.json())
            .then((answer) => {
              label.hidden = !(
                answer.enabled === true &&
                answer.consent === this.dataset.marketing
              );
            })
            .catch(() => {});
        }
      }
      _psisay(key) {
        this.querySelector("[role=status]").textContent = key
          ? this.getAttribute("data-msg-" + key) || ""
          : "";
      }
      async _psisend() {
        const form = this._psiform;
        const phone = form.querySelector("[type=tel]");
        const box = form.querySelector("[type=checkbox]");
        const button = form.querySelector("button");
        const id = this._psivariant();
        if (!id || button.disabled) return;
        const number = phone.value.replace(/[\s().-]/g, "");
        phone.removeAttribute("aria-invalid");
        if (!/^\+[1-9]\d{6,14}$/.test(number)) {
          phone.setAttribute("aria-invalid", "true");
          this._psisay("phone");
          phone.focus();
          return;
        }
        // Consent is never assumed: the box starts empty on every load.
        if (!box.checked) {
          this._psisay("tick");
          box.focus();
          return;
        }
        button.disabled = true;
        this._psisay("");
        let status = 0;
        let error = "";
        try {
          const response = await fetch(
            (this.dataset.proxy || "/apps/stock-options") + "/f/sms/subscribe",
            {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Accept: "application/json",
              },
              body: JSON.stringify({
                id,
                phone: number,
                consent: this.dataset.consent,
                locale: this.dataset.locale || undefined,
              }),
            },
          );
          status = response.status;
          if (status !== 202)
            error = (await response.json().catch(() => ({}))).error || "";
        } catch {
          status = 0;
        }
        button.disabled = false;
        if (status === 202) {
          // Marketing consent is its own record, sent only when its own
          // box is showing and ticked.
          const more = form.querySelector("[data-marketing-box]");
          if (more?.checked && !more.parentNode.hidden)
            fetch(
              (this.dataset.proxy || "/apps/stock-options") +
                "/f/klaviyo/sms/consent",
              {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  id,
                  phone: number,
                  consent: this.dataset.marketing,
                  wording: this.dataset.marketingLang,
                  locale: this.dataset.locale || undefined,
                }),
              },
            ).catch(() => {});
          if (more) more.checked = false;
          phone.value = "";
          box.checked = false;
          this._psisay("ok");
        } else if (error === "invalid_phone") {
          phone.setAttribute("aria-invalid", "true");
          this._psisay("phone");
        } else if (error === "unsupported_country") this._psisay("country");
        else this._psisay("error");
      }
    },
  );
}
