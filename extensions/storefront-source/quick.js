// Quick preorder and restock signup from product cards, the featured product
// and the theme's quick view, with a variant choice. Opt in per block.
//
// The element only adds its own button and its own dialog. It never edits a
// theme control and never sells on a hint: the card hint decides whether a
// button shows, and the built-in cart, status and subscribe routes decide
// what the buyer can do. Any failed or unexpected answer leaves the theme
// exactly as it was.
if (!customElements.get("prestockit-quick")) {
  const json = "application/json";
  const digits = /^[1-9]\d{0,23}$/;
  const english = {
    preorder: "Preorder",
    notify: "Notify me",
    both: "Preorder or get notified",
    title: "Choose an option",
    variant: "Option",
    quantity: "Quantity",
    details: "View full details",
    close: "Close",
    loading: "Checking availability…",
    unavailable:
      "This option can’t be ordered here right now. Open the product page for details.",
    none: "Nothing to preorder or sign up for right now.",
    withdraw: "To withdraw later, open the product page and enter this code.",
    terms: "Pay in full today. Expected ship date",
    each: "per item before discounts.",
    acknowledge:
      "I understand I’ll pay in full today and the ship date is an estimate.",
    buy: "Preorder now",
    email: "Email for one restock alert",
    disclosure: "No charge. This does not reserve stock.",
    received:
      "If eligible, you’ll receive one restock email. Already signed up? Keep your original withdrawal code.",
    save: "Save this private code to withdraw your request here later.",
    changed:
      "Availability changed. Review the current purchase options before continuing.",
    cart: "Check your cart before trying again.",
    unsaved: "Could not save this alert. Please try again.",
    unconfirmed:
      "Check your cart before paying. The preorder plan could not be confirmed.",
    amount: "Enter a whole quantity of at least one.",
  };
  // Alert receipts stay in this document only, never in attributes or storage.
  const receipts = new Map();
  const make = (tag, props, ...children) => {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...children);
    return node;
  };
  const handleOf = (link) => {
    if (link.origin !== location.origin) return;
    const match = /\/products\/([^/]+)\/?$/.exec(link.pathname);
    try {
      return match && decodeURIComponent(match[1]);
    } catch {}
  };

  customElements.define(
    "prestockit-quick",
    class extends HTMLElement {
      connectedCallback() {
        const data = this.dataset;
        this._psicards = new Map();
        this._psistates = new Map();
        this._psiqueue = new Set();
        this._psirun = 0;
        if (
          !/^\/(apps|a|tools|community)\/[a-z0-9_-]+(\/f\/markets\/c\/[A-Z]{2})?$/i.test(
            data.proxy,
          ) ||
          !/^\/(?!\/)/.test(data.root || "")
        )
          return;
        this._psiroot = data.root.replace(/\/?$/, "/");
        this._psiclick = (e) => this._psiintercept(e);
        this._psishow = (e) => {
          if (e.persisted) this._psiscan(true);
        };
        if (data.intercept === "true") {
          document.addEventListener("click", this._psiclick, true);
          document.addEventListener("submit", this._psiclick, true);
        }
        window.addEventListener("pageshow", this._psishow);
        if (data.scan === "cards") {
          this._psiarea = document.querySelector("main") || document.body;
          // Filters and infinite scroll replace cards. Look again, but never
          // because of a button this element added itself.
          this._psiwatch = new MutationObserver((records) => {
            if (
              records.some(
                (r) =>
                  !r.target.closest?.(".psi-quick-dialog") &&
                  [...r.addedNodes, ...r.removedNodes].some(
                    (n) =>
                      n.nodeType === 1 &&
                      !n.matches("[data-psi-quick],.psi-quick-dialog"),
                  ),
              )
            ) {
              clearTimeout(this._psilater);
              this._psilater = setTimeout(() => this._psiscan(), 200);
            }
          });
          this._psiwatch.observe(this._psiarea, {
            childList: true,
            subtree: true,
          });
        }
        this._psiscan();
      }
      disconnectedCallback() {
        this._psirun++;
        clearTimeout(this._psilater);
        clearTimeout(this._psiflush);
        this._psiwatch?.disconnect();
        this._psiview?.disconnect();
        document.removeEventListener("click", this._psiclick, true);
        document.removeEventListener("submit", this._psiclick, true);
        window.removeEventListener("pageshow", this._psishow);
        for (const [card, row] of this._psicards ?? []) {
          card.removeAttribute("data-psi-card");
          if (row.own) row.button.remove();
          else row.button.hidden = true;
        }
        this._psidialog?.remove();
        this._psidialog = null;
      }
      _psiword(key) {
        const value = this.getAttribute("data-t-" + key);
        return !value || /{{|Translation missing/i.test(value)
          ? english[key]
          : value;
      }
      async _psifetch(path, body) {
        const url = new URL(path, location.origin);
        if (url.origin !== location.origin) throw Error();
        const r = await fetch(url, {
          method: body ? "POST" : "GET",
          headers: body ? { "Content-Type": json, Accept: json } : undefined,
          body: body ? JSON.stringify(body) : undefined,
          cache: "no-store",
          signal: AbortSignal.timeout(12000),
          redirect: "error",
          referrerPolicy: "no-referrer",
        });
        if (!r.ok) throw Error();
        return r;
      }
      // Find product cards without knowing the theme: an element matching the
      // merchant's card selector that links to exactly one product.
      _psiscan(fresh) {
        const cards = this._psicards;
        if (fresh) this._psistates.clear();
        for (const [card, row] of cards) {
          if (card.isConnected && row.button.isConnected && !fresh) continue;
          if (row.own) row.button.remove();
          else row.button.hidden = true;
          card.removeAttribute("data-psi-card");
          this._psiview?.unobserve(card);
          cards.delete(card);
        }
        const add = (card, handle, url, button, own) => {
          card.setAttribute("data-psi-card", "");
          button.hidden = true;
          button.onclick = () => this._psiopen(card, button);
          cards.set(card, { handle, url, button, own });
        };
        if (this.dataset.scan === "cards") {
          let found;
          try {
            found = this._psiarea.querySelectorAll(this.dataset.cards);
          } catch {
            return;
          }
          for (const card of found) {
            if (cards.size >= 250) break;
            if (
              cards.has(card) ||
              card.hasAttribute("data-psi-card") ||
              card.parentElement?.closest("[data-psi-card]") ||
              card.closest("header,footer,nav,dialog,[role=dialog]")
            )
              continue;
            const handles = new Map();
            for (const link of card.querySelectorAll("a[href]")) {
              const handle = handleOf(link);
              if (handle && !handles.has(handle))
                handles.set(handle, link.origin + link.pathname);
            }
            if (handles.size !== 1) continue;
            const [[handle, url]] = handles;
            const button = make("button", {
              type: "button",
              className: "button psi-quick-open",
            });
            button.setAttribute("data-psi-quick", "");
            button.setAttribute("aria-haspopup", "dialog");
            card.append(button);
            add(card, handle, url, button, true);
          }
        } else if (!cards.size) {
          const button = this.querySelector("button[data-psi-quick]");
          const link = make("a", { href: this.dataset.url || "" });
          const handle = handleOf(link);
          if (button && handle && digits.test(this.dataset.product))
            add(this, handle, link.origin + link.pathname, button, false);
        }
        if (!this._psiview && window.IntersectionObserver)
          this._psiview = new IntersectionObserver((entries) => {
            for (const e of entries)
              if (e.isIntersecting) this._psiwant(cards.get(e.target));
          });
        for (const [card, row] of cards) {
          if (this._psiview) this._psiview.observe(card);
          else this._psiwant(row);
        }
      }
      _psiwant(row) {
        if (!row) return;
        if (this._psistates.has(row.handle)) return this._psipaint();
        this._psiqueue.add(row.handle);
        clearTimeout(this._psiflush);
        this._psiflush = setTimeout(() => this._psihints(), 50);
      }
      // One batched hint request for the cards in view. No answer, no button.
      async _psihints() {
        const run = this._psirun;
        const handles = [...this._psiqueue].slice(0, 25);
        for (const handle of handles) {
          this._psiqueue.delete(handle);
          this._psistates.set(handle, null);
        }
        if (!handles.length) return;
        try {
          const { products } = await (
            await this._psifetch(this.dataset.proxy + "/f/quick-cards/state", {
              version: 1,
              handles,
            })
          ).json();
          if (run !== this._psirun || !Array.isArray(products)) return;
          for (const item of products)
            if (
              handles.includes(item.handle) &&
              digits.test(item.product) &&
              (item.preorder === true || item.alert === true)
            )
              this._psistates.set(item.handle, item);
          this._psipaint();
        } catch {
          // The theme stays as it was.
        }
        if (this._psiqueue.size) this._psihints();
      }
      _psipaint() {
        for (const row of this._psicards.values()) {
          const state = this._psistates.get(row.handle);
          const known =
            state &&
            (row.own || state.product === this.dataset.product) &&
            (this.dataset.offer !== "alert" || state.alert) &&
            (this.dataset.offer !== "preorder" || state.preorder);
          if (known) {
            const only = this.dataset.offer;
            const text = this._psiword(
              state.preorder && state.alert && !only
                ? "both"
                : state.preorder && only !== "alert"
                  ? "preorder"
                  : "notify",
            );
            if (row.button.textContent !== text) row.button.textContent = text;
          }
          row.button.hidden = !known;
        }
      }
      // A preorder product cannot be added by the theme's own quick add: the
      // cart would refuse it without a plan. Opt in to open this dialog.
      _psiintercept(e) {
        if (e.defaultPrevented) return;
        const origin = e.target.closest?.("button,[type=submit],form");
        const card = origin?.closest("[data-psi-card]");
        const row = this._psicards.get(card);
        if (
          !row ||
          row.button.hidden ||
          origin.hasAttribute("data-psi-quick") ||
          !this._psistates.get(row.handle)?.preorder ||
          this.dataset.offer === "alert" ||
          !(
            (origin.form || origin).action?.includes?.("/cart/add") ||
            origin.closest(
              'modal-opener,quick-add-component,[class*="quick-add"],[class*="quick-view"],[class*="quickview"],[data-product-url]',
            )
          )
        )
          return;
        e.preventDefault();
        e.stopImmediatePropagation();
        this._psiopen(card, row.button);
      }
      _psibuild() {
        const word = (key) => this._psiword(key);
        const id = "psi-quick-" + Math.random().toString(36).slice(2, 9);
        const ui = (this._psiui = {
          heading: make("h2", { id: id + "-h", textContent: word("title") }),
          close: make("button", {
            type: "button",
            className: "psi-quick-close",
            textContent: word("close"),
          }),
          select: make("select", { id: id + "-v" }),
          terms: make("p", { id: id + "-t" }),
          ack: make("input", { type: "checkbox", required: true }),
          quantity: make("input", {
            type: "number",
            id: id + "-q",
            min: "1",
            max: "99",
            step: "1",
            value: "1",
            required: true,
            inputMode: "numeric",
          }),
          buy: make("button", {
            type: "button",
            className: "button",
            textContent: word("buy"),
          }),
          email: make("input", {
            type: "email",
            id: id + "-e",
            autocomplete: "email",
            maxLength: 254,
            required: true,
          }),
          send: make("button", {
            type: "button",
            className: "button",
            textContent: word("notify"),
          }),
          code: make("code"),
          status: make("p"),
          link: make("a", { textContent: word("details") }),
        });
        ui.status.setAttribute("role", "status");
        ui.terms.setAttribute("aria-live", "polite");
        ui.ack.setAttribute("aria-describedby", ui.terms.id);
        ui.buy.setAttribute("aria-describedby", ui.terms.id);
        ui.email.setAttribute("aria-describedby", id + "-d");
        ui.pick = make(
          "p",
          {},
          make("label", {
            htmlFor: ui.select.id,
            textContent: word("variant"),
          }),
          ui.select,
        );
        ui.sale = make(
          "div",
          { hidden: true },
          ui.terms,
          make("label", {}, ui.ack, " " + word("acknowledge")),
          make(
            "p",
            {},
            make("label", {
              htmlFor: ui.quantity.id,
              textContent: word("quantity"),
            }),
            ui.quantity,
          ),
          ui.buy,
        );
        ui.receipt = make(
          "p",
          { hidden: true },
          word("save") + " ",
          ui.code,
          " " + word("withdraw"),
        );
        ui.alert = make(
          "div",
          { hidden: true },
          make("label", { htmlFor: ui.email.id, textContent: word("email") }),
          ui.email,
          make("p", { id: id + "-d", textContent: word("disclosure") }),
          ui.send,
          ui.receipt,
        );
        const dialog = (this._psidialog = make(
          "dialog",
          { className: "psi-quick-dialog" },
          ui.close,
          ui.heading,
          ui.pick,
          ui.sale,
          ui.alert,
          ui.status,
          ui.link,
        ));
        dialog.setAttribute("aria-labelledby", ui.heading.id);
        ui.close.onclick = () => dialog.close();
        // A click on the backdrop closes, like Escape.
        dialog.onclick = (e) => {
          if (e.target === dialog) dialog.close();
        };
        dialog.onclose = () => {
          this._psirun++;
          this._psiopener?.focus();
        };
        ui.select.onchange = () => this._psichoose();
        ui.buy.onclick = () => this._psibuy();
        ui.send.onclick = () => this._psinotify();
        document.body.append(dialog);
      }
      async _psiopen(card, opener) {
        const row = this._psicards.get(card);
        const state = row && this._psistates.get(row.handle);
        if (!state) return;
        if (!this._psidialog) this._psibuild();
        const ui = this._psiui;
        const run = ++this._psirun;
        this._psiopener = opener;
        this._psirow = row;
        this._psiproduct = state.product;
        this._psilist = [];
        ui.select.replaceChildren();
        ui.pick.hidden = ui.sale.hidden = ui.alert.hidden = true;
        ui.link.href = row.url;
        ui.status.textContent = this._psiword("loading");
        if (!this._psidialog.open) this._psidialog.showModal();
        try {
          const proxy = this.dataset.proxy;
          const options = await (
            await this._psifetch(proxy + "/f/quick-cards/options", {
              version: 1,
              product: state.product,
            })
          ).json();
          const ids = options.variants.map((v) => v.id);
          if (
            options.product !== state.product ||
            options.more ||
            !ids.length ||
            !ids.every((v) => digits.test(v))
          )
            throw Error();
          const live = await (
            await this._psifetch(proxy + "/cart", { version: 2, variants: ids })
          ).json();
          if (run !== this._psirun) return;
          // Market wording (features/markets), when the block uses the
          // market path. Shown as text only.
          const notes = live.market?.notes;
          this._psinote =
            notes?.[document.documentElement.lang.slice(0, 2)] ?? notes?.en;
          const only = this.dataset.offer;
          for (const v of live.variants) {
            const title = options.variants.find((o) => o.id === v.id)?.title;
            if (typeof title !== "string") continue;
            if (v.mode === "alert" && only !== "preorder")
              this._psilist.push({ id: v.id, title });
            else if (
              v.mode === "preorder" &&
              only !== "alert" &&
              digits.test(v.plan) &&
              Date.parse(v.eta + "T12:00Z") > live.serverNow &&
              (v.ends == null || v.ends > live.serverNow)
            )
              this._psilist.push({ ...v, title });
          }
          if (!this._psilist.length) {
            ui.status.textContent = this._psiword("none");
            return;
          }
          for (const v of this._psilist)
            ui.select.append(
              make("option", {
                value: v.id,
                textContent:
                  (v.title ? v.title + " · " : "") +
                  this._psiword(v.plan ? "preorder" : "notify"),
              }),
            );
          ui.pick.hidden =
            this._psilist.length === 1 && !this._psilist[0].title;
          await this._psichoose();
        } catch {
          if (run === this._psirun)
            ui.status.textContent = this._psiword("unavailable");
        }
      }
      // The buyer's real checkout charge, formatted by Shopify in Liquid.
      // The featured block renders it. For a card, read it from the Preorder
      // block on the product page, inside an inert template.
      async _psicharge(v) {
        const own = this.querySelectorAll(
          '[data-charge="' + v.id + ":" + v.plan + '"]',
        );
        if (own.length === 1 && own[0].textContent.trim())
          return own[0].textContent.trim();
        const row = this._psirow;
        const read = async (section) => {
          const url = new URL(row.url);
          url.searchParams.set("variant", v.id);
          if (section) url.searchParams.set("section_id", section);
          const template = document.createElement("template");
          template.innerHTML = await (await this._psifetch(url)).text();
          const blocks = [
            ...template.content.querySelectorAll("stock-options"),
          ].filter(
            (b) =>
              b.dataset.product === this._psiproduct && b.dataset.id === v.id,
          );
          const prices = blocks[0]?.querySelectorAll(
            '[data-full-charge="' + v.plan + '"]',
          );
          const amount = prices?.length === 1 && prices[0].textContent.trim();
          if (!amount) throw Error();
          row.section = blocks[0].dataset.section;
          return amount;
        };
        if (row.section)
          try {
            return await read(row.section);
          } catch {}
        return read();
      }
      async _psichoose() {
        const ui = this._psiui;
        const run = this._psirun;
        const v = (this._psipick = this._psilist.find(
          (item) => item.id === ui.select.value,
        ));
        ui.sale.hidden = ui.alert.hidden = ui.receipt.hidden = true;
        ui.ack.checked = ui.buy.disabled = false;
        ui.status.textContent = "";
        if (!v) return;
        if (!v.plan) {
          ui.alert.hidden = false;
          return;
        }
        ui.status.textContent = this._psiword("loading");
        try {
          const amount = await this._psicharge(v);
          if (run !== this._psirun || this._psipick !== v) return;
          ui.terms.textContent =
            amount +
            " " +
            this._psiword("each") +
            " " +
            this._psiword("terms") +
            " " +
            v.eta +
            "." +
            (this._psinote ? " " + this._psinote : "");
          ui.status.textContent = "";
          ui.sale.hidden = false;
        } catch {
          // No verified price, no sale from here.
          if (run === this._psirun && this._psipick === v)
            ui.status.textContent = this._psiword("unavailable");
        }
      }
      async _psibuy() {
        const ui = this._psiui;
        const v = this._psipick;
        const run = this._psirun;
        if (this._psibusy || !v?.plan || ui.sale.hidden) return;
        if (!ui.ack.checked) return ui.ack.reportValidity();
        const quantity = Number(ui.quantity.value);
        if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > 99) {
          ui.status.textContent = this._psiword("amount");
          return ui.quantity.focus();
        }
        this._psibusy = ui.buy.disabled = true;
        // Once Shopify accepted a cart write, this button never sends another
        // for the same choice, whatever the answer looked like.
        let added = false;
        try {
          // Ask again right before the cart write. A changed offer is never
          // sold on the terms the buyer acknowledged a moment ago.
          const now = await (
            await this._psifetch(this.dataset.proxy + "/status", {
              id: v.id,
              version: 2,
            })
          ).json();
          if (run !== this._psirun) return;
          if (
            now.mode !== "preorder" ||
            now.plan !== v.plan ||
            now.eta !== v.eta ||
            (now.ends ?? null) !== (v.ends ?? null)
          ) {
            await this._psiopen(
              [...this._psicards].find(([, r]) => r === this._psirow)[0],
              this._psiopener,
            );
            ui.status.textContent = this._psiword("changed");
            return;
          }
          const response = await this._psifetch(this._psiroot + "cart/add.js", {
            items: [
              {
                id: v.id,
                quantity,
                selling_plan: v.plan,
                properties: {
                  _preorder_plan: v.plan,
                  "Expected shipment": v.eta,
                },
              },
            ],
          });
          added = true;
          const line = (await response.json()).items[0];
          if (
            String(line.variant_id ?? line.id) !== v.id ||
            String(line.selling_plan_allocation?.selling_plan?.id) !== v.plan
          ) {
            ui.status.textContent = this._psiword("unconfirmed");
            return;
          }
          const review = document.querySelector("prestockit-cart");
          if (review?.review) {
            this._psidialog.close();
            return review.review(line.key, quantity, v.id, v.plan);
          }
          location.assign(
            this._psiroot +
              (this.dataset.after === "checkout" ? "checkout" : "cart"),
          );
        } catch {
          if (run === this._psirun) {
            ui.ack.checked = false;
            ui.status.textContent = this._psiword("cart");
          }
        } finally {
          this._psibusy = false;
          ui.buy.disabled = added;
        }
      }
      async _psinotify() {
        const ui = this._psiui;
        const v = this._psipick;
        const run = this._psirun;
        if (this._psibusy || !v || v.plan || ui.alert.hidden) return;
        if (!ui.email.reportValidity()) return;
        const email = ui.email.value.trim();
        const key = this.dataset.proxy + ":" + v.id + ":" + email.toLowerCase();
        this._psibusy = ui.send.disabled = ui.email.disabled = true;
        try {
          const data = await (
            await this._psifetch(this.dataset.proxy + "/subscribe", {
              id: v.id,
              email,
              locale: document.documentElement.lang || "en",
              version: 2,
              previousReceipt: receipts.get(key),
            })
          )
            .json()
            .catch(() => null);
          if (
            typeof data?.receipt === "string" &&
            (data.receiptCurrent === true || !receipts.has(key))
          )
            receipts.set(key, data.receipt);
          if (run !== this._psirun || this._psipick !== v) return;
          ui.email.value = "";
          ui.code.textContent = receipts.get(key) ?? "";
          ui.receipt.hidden = !receipts.has(key);
          ui.status.textContent = this._psiword("received");
        } catch {
          if (run === this._psirun)
            ui.status.textContent = this._psiword("unsaved");
        } finally {
          this._psibusy = ui.send.disabled = ui.email.disabled = false;
        }
      }
    },
  );
}
