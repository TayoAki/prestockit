// An optional view of the existing product block. Never fetch a second
// availability feed or change the cart, form or checkout controls.
if (!customElements.get("prestockit-offer")) {
  const expired = new WeakMap();
  customElements.define(
    "prestockit-offer",
    class extends HTMLElement {
      connectedCallback() {
        const section = this.closest(".shopify-section");
        if (!section) return;
        this._psisection = section;
        this._psirender = () => this._psidraw();
        this._psiresume = (event) => {
          if (event.type === "pageshow" && !event.persisted) return;
          // Suspend display until the purchase block has a new status response.
          this._psistale = this._psisource()?.state;
          this._psimin = performance.now();
          this._psidraw();
        };
        this._psiobserver = new MutationObserver((changes) => {
          if (changes.some((c) => !this.contains(c.target))) this._psidraw();
        });
        this._psiobserver.observe(section, {
          subtree: true,
          childList: true,
          attributeFilter: ["data-mounted"],
        });
        document.addEventListener("visibilitychange", this._psiresume, true);
        window.addEventListener("pageshow", this._psiresume, true);
        this._psidraw();
      }
      disconnectedCallback() {
        clearTimeout(this._psitimer);
        this._psiobserver?.disconnect();
        document.removeEventListener("visibilitychange", this._psiresume, true);
        window.removeEventListener("pageshow", this._psiresume, true);
        this.hidden = true;
      }
      _psisource() {
        const { product, theme, section } = this.dataset;
        if (!/^\d+$/.test(product) || !/^\d+$/.test(theme) || !section) return;
        const list = this._psisection.querySelectorAll("stock-options");
        const widget = list[0];
        if (
          list.length === 1 &&
          widget.dataset.product === product &&
          widget.dataset.theme === theme &&
          widget.dataset.section === section &&
          widget.dataset.version === "2"
        )
          return widget;
      }
      _psidraw() {
        clearTimeout(this._psitimer);
        const badge = this.querySelector("[data-badge]");
        const timer = this.querySelector("[data-countdown]");
        const time = timer?.querySelector("time");
        const source = this._psisource();
        const state = source?.state;
        const hide = () => {
          this.hidden = true;
          if (badge) badge.hidden = true;
          if (timer) timer.hidden = true;
          if (time?.textContent) time.textContent = "";
        };
        if (
          !this.isConnected ||
          document.hidden ||
          !state ||
          state === this._psistale ||
          source.dataset.mounted !== "true" ||
          !source.form?.() ||
          source.current?.() !== source.variant ||
          !/^\d+$/.test(source.variant) ||
          state.mode !== "preorder" ||
          !/^\d+$/.test(state.plan) ||
          !state.amount ||
          !Number.isFinite(state.observed) ||
          state.observed < (this._psimin ?? 0)
        )
          return hide();

        const age = performance.now() - state.observed;
        const dispatch = Date.parse(state.eta + "T12:00Z");
        if (age < 0 || age > 31000 || !Number.isFinite(dispatch)) return hide();
        let remaining;
        if (state.ends != null || state.serverNow != null) {
          if (
            !Number.isSafeInteger(state.ends) ||
            !Number.isSafeInteger(state.serverNow) ||
            state.serverNow <= 0 ||
            state.ends >= dispatch
          )
            return hide();
          remaining = state.ends - state.serverNow - age;
          if (remaining <= 0) {
            hide();
            // At most one additional recheck per cutoff, even with duplicate
            // optional blocks. Only the purchase widget decides what is buyable.
            if (expired.get(source) !== state.ends) {
              expired.set(source, state.ends);
              source.update?.(true);
            }
            return;
          }
        } else if (dispatch <= Date.now()) return hide();
        if (badge) badge.hidden = false;
        if (timer) timer.hidden = !remaining || !time;
        if (time && remaining) {
          const seconds = Math.ceil(remaining / 1000);
          const numbers = [
            Math.floor(seconds / 86400),
            Math.floor(seconds / 3600) % 24,
            Math.floor(seconds / 60) % 60,
            seconds % 60,
          ];
          const locale =
            /^(fr|es)\b/i.exec(document.documentElement.lang)?.[1] || "en";
          if (!this._psiformats)
            this._psiformats = ["day", "hour", "minute", "second"].map(
              (unit) =>
                new Intl.NumberFormat(locale, {
                  style: "unit",
                  unit,
                }),
            );
          const text = numbers
            .map((n, i) => (n ? this._psiformats[i].format(n) : ""))
            .filter(Boolean)
            .join(" ");
          time.dateTime = new Date(state.ends).toISOString();
          if (time.textContent !== text) time.textContent = text;
        }
        this.hidden = !badge && (!timer || timer.hidden);
        this._psitimer = setTimeout(
          this._psirender,
          Math.min(1000, remaining || 1000),
        );
      }
    },
  );
}
