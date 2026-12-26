if (!customElements.get("stock-options")) {
  // Shopify can replace the whole section on variant changes. Share
  // receipts only within this document, never in attributes or storage.
  const json = "application/json";
  const statusSelector = " [role=status]";
  const receipts = new Map();
  const requests = new Map();
  // Signup options (first name, marketing consent, confirmation email) come
  // from the app, once per page and proxy. null means the app has none.
  const signupOptions = new Map();
  const termKeys = ["plan", "eta", "amount", "mail", "ends"];
  const changed = (before, after) =>
    termKeys.some((key) => before[key] !== after[key]);
  customElements.define(
    "stock-options",
    class extends HTMLElement {
      _psiversion = 0;
      $(name, tail = "") {
        return this.querySelector("[data-" + name + "]" + tail);
      }
      _psiword(key, fallback) {
        const value = this.getAttribute("data-msg-" + key);
        return !value || /{{|Translation missing/.test(value)
          ? this.getAttribute("data-en-" + key) || fallback
          : value;
      }
      connectedCallback() {
        if (!this.$("remove")) {
          const observer = (this._psiobserver = new MutationObserver(() => {
            if (this.$("remove")) {
              observer.disconnect();
              this.connectedCallback();
            }
          }));
          observer.observe(this, { childList: true, subtree: true });
          return;
        }
        // A section can be reattached or replaced by the theme editor.
        this._psicode = this.querySelector("textarea");
        this._psiemail = this.querySelector("[type=email]");
        this._psiemail.oninput = () => this._psireceipt();
        const ack = (this._psiack = this.$("ack=true"));
        if (ack)
          ack.onchange = () =>
            (this._psisigned = ack.checked ? this._psiterms() : null);
        const choice = (this._psichoice = this.$("choice=true"));
        if (choice)
          choice.onchange = () => {
            this._psisigned = null;
            // The object identity distinguishes a new choice of the same action.
            this._psipick = { terms: this._psiterms() };
            this._psiagree();
          };
        this.$("buy").onclick = () => this.submit(true);
        this.$("notify").onclick = () => this.submit(false);
        this.$("remove").onclick = () => this.withdraw();
        this.$("retry").onclick = () => this.update(true);
        this._psiblockPurchase = (e) => {
          if (!this._psiprotected || this.contains(e.target)) return;
          const target =
            e.type === "submit"
              ? e.target
              : e.target.closest?.(
                  "button:not([type]),[type=submit],shopify-accelerated-checkout,.shopify-payment-button,[data-dynamic-checkout]",
                );
          const form =
            e.type === "submit"
              ? target
              : target?.form || target?.closest("form");
          if (
            form &&
            (form === this.form() ||
              (form.matches('form[action*="/cart/add"]') &&
                form.elements.namedItem("id")?.value === this.current()))
          ) {
            e.preventDefault();
            e.stopImmediatePropagation();
            (choice && !choice.hidden
              ? choice.querySelector(":checked") || choice.elements[0]
              : this.$(this.state?.plan ? "buy" : "retry")
            ).focus();
          }
        };
        this._psirefresh = () => {
          if (!document.hidden && !this._psipending && !this._psibusy)
            this.update(true);
        };
        this._psiresume = (event) => {
          if (event.persisted) this._psirefresh();
        };
        this._psichange = (e) => {
          if (e.target.matches('[name="id"]')) this.update();
        };
        this._psievents("addEventListener");
        this._psitimer = setInterval(() => {
          if (!document.hidden)
            this.update(performance.now() >= this._psirefreshAt);
        }, 400);
        this.update();
      }
      _psievents(method) {
        document[method]("submit", this._psiblockPurchase, true);
        document[method]("click", this._psiblockPurchase, true);
        document[method]("change", this._psichange);
        document[method]("visibilitychange", this._psirefresh);
        window[method]("pageshow", this._psiresume);
      }
      disconnectedCallback() {
        this._psiobserver?.disconnect();
        clearInterval(this._psitimer);
        clearTimeout(this._psiretryTimer);
        this._psievents("removeEventListener");
        this._psiversion++;
        this._psiunmount();
        this.variant = null;
        this._psipending = false;
      }
      _psiunmount() {
        this.state = null;
        this.removeAttribute("data-mounted");
        this._psirestore();
      }
      get _psiprotected() {
        return this.hasAttribute("data-plan-required") || this._psiguarded;
      }
      _psirestore() {
        this._psiprotectedForm?.removeAttribute("data-stock-plan");
        this._psiprotectedForm = null;
        this._psisuppressed?.forEach((el) =>
          el.removeAttribute("data-stock-suppressed"),
        );
        this._psisuppressed = [];
      }
      _psisuppress() {
        const form = this.form();
        if (!form || form === this._psiprotectedForm) return;
        this._psiprotectedForm = form;
        form.setAttribute("data-stock-plan", "");
        this._psisuppressed = [
          ...[...form.elements].filter((control) => control.type === "submit"),
          ...form.querySelectorAll(
            "[type=submit],.shopify-payment-button,shopify-accelerated-checkout",
          ),
        ];
        this._psisuppressed.forEach((el) =>
          el.setAttribute("data-stock-suppressed", ""),
        );
      }
      form() {
        const section = this.closest(".shopify-section");
        return (
          document.getElementById("product-form-" + this.dataset.section) ||
          document.getElementById("ProductForm-" + this.dataset.section) ||
          section?.querySelector('form[data-type="add-to-cart-form"]') ||
          section?.querySelector('form[action*="/cart/add"]:has([name="id"])')
        );
      }
      current() {
        return (
          this.form()?.querySelector('[name="id"]')?.value ??
          new URL(location).searchParams.get("variant") ??
          this.dataset.id
        );
      }
      _psimatchesSelection(version, id) {
        return (
          this.isConnected &&
          this._psiversion === version &&
          this.current() === id &&
          this.form() === this._psilastForm
        );
      }
      // Keep the exact purchase terms in memory for this widget only.
      // Comparing the full tuple avoids collisions and sends no consent data.
      _psiterms() {
        return JSON.stringify([
          this.variant,
          termKeys.map((key) => this.state?.[key]),
          this._psichoice?.elements[0].checked,
          this.$("terms").textContent,
          this.form()?.elements.namedItem("quantity")?.value,
        ]);
      }
      _psiagree(prompt, buy = true) {
        // Bind the choice and any later acknowledgement to the same terms.
        // Never count a click on either action as selecting that action.
        const choice = this._psichoice;
        const box = this._psiack;
        if (
          box?.checked &&
          (!this.state?.plan || this._psisigned !== this._psiterms())
        )
          box.checked = false;
        if (choice) {
          const [paid, free] = choice.elements;
          if (choice.hidden || this._psipick?.terms !== this._psiterms())
            paid.checked = free.checked = false;
          if (!choice.hidden) {
            this.$("sale").toggleAttribute("hidden", !paid.checked);
            this.$("alert").toggleAttribute("hidden", !free.checked);
            if (!(buy ? paid : free).checked) return false;
          }
        }
        if (!box || !buy) return true;
        if (prompt && !box.checked) box.reportValidity();
        return box.checked;
      }
      async _psifetch(path, body) {
        const url = new URL(path, location.origin);
        if (url.origin !== location.origin) throw Error();
        const r = await fetch(url, {
          method: body && "POST",
          headers: body && { "Content-Type": json, Accept: json },
          body: JSON.stringify(body),
          cache: "no-store",
          signal: AbortSignal.timeout(12000),
          redirect: "error",
        });
        if (!r.ok) throw Error();
        return r;
      }
      async _psicharge(id, plan, fresh) {
        // Ask Liquid to format the buyer's actual checkout charge. Never convert
        // from shop currency or index product.variants (large catalogs truncate).
        let block = this;
        if (fresh || id !== this.dataset.id) {
          const url = new URL(location);
          url.searchParams.set("variant", id);
          url.searchParams.set("section_id", this.dataset.section);
          const response = await this._psifetch(url);
          // Read text only from an inert template. Never move HTML, scripts or
          // attributes from the section response into the active document.
          const template = document.createElement("template");
          template.innerHTML = await response.text();
          const matches = [
            ...template.content.querySelectorAll("stock-options"),
          ].filter(
            ({ dataset: b }) =>
              b.id === id &&
              ["product", "section", "block"].every(
                (k) => b[k] === this.dataset[k],
              ),
          );
          if (matches.length !== 1) throw Error();
          block = matches[0];
        }
        const prices = block.querySelectorAll(
          '[data-full-charge="' + plan + '"]',
        );
        const amount = prices.length === 1 && prices[0].textContent.trim();
        if (!amount) throw Error();
        return amount;
      }
      async _psiavailability(id, fresh) {
        if (!/^\d+$/.test(id)) throw Error();
        // Start the freshness clock before network transit. Optional product
        // details must never extend an offer by the section rendering latency.
        const observed = performance.now();
        const state = await (
          await this._psifetch(this.dataset.proxy + "/status", {
            id,
            version: 2,
          })
        ).json();
        if (state.plan) {
          const date = Date.parse(state.eta + "T12:00Z");
          state.observed = observed;
          if (
            !state.plan.match(/^\d+$/) ||
            !(date > (state.serverNow ?? Date.now())) ||
            (this._psichoice &&
              (!state.mode || typeof state.mail !== "boolean")) ||
            (state.mode && state.mode !== "preorder")
          )
            throw Error();
          if (this._psichoice || /^\d+$/.test(this.dataset.product)) {
            state.amount = await this._psicharge(id, state.plan, fresh);
          }
          // The Shopify price refresh can outlast the server's remaining
          // window. Apply the cutoff even when the timer block is absent.
          if (
            state.ends != null &&
            !(
              Number.isSafeInteger(state.ends) &&
              Number.isSafeInteger(state.serverNow) &&
              state.serverNow > 0 &&
              state.ends < date &&
              state.ends - state.serverNow > performance.now() - observed
            )
          )
            return { mode: "blocked", mail: state.mail };
        }
        if (state.mode === "preorder" && !state.plan) throw Error();
        return state;
      }
      _psireceipt(code = "") {
        // Existing buyers still need to withdraw after a restock or pause.
        this.$("withdraw").hidden = false;
        this.$("receipt").hidden = !code;
        this.$("receipt", " code").textContent = code;
        this._psicode.value = code;
        this.$("withdraw", statusSelector).textContent = "";
      }
      async withdraw() {
        const button = this.$("remove");
        const status = this.$("withdraw", statusSelector);
        const receipt = this._psicode.value.trim();
        const id = this.variant;
        if (!receipt) {
          status.textContent = this._psiword("required");
          this._psicode.focus();
          return;
        }
        button.disabled = true;
        try {
          await this._psifetch(this.dataset.proxy + "/withdraw", { receipt });
          for (const [key, code] of receipts) {
            if (code === receipt) receipts.delete(key);
          }
          if (id === this.variant && this._psicode.value.trim() === receipt) {
            this._psireceipt();
            status.textContent = this._psiword("removed");
          }
        } catch {
          if (id === this.variant) status.textContent = this._psiword("failed");
        } finally {
          button.disabled = false;
        }
      }
      async update(force = false) {
        const id = this.current();
        const same = this.variant === id && this._psilastForm === this.form();
        if (!same) this._psipick = this._psisigned = null;
        this._psiagree();
        if (same && (!force || this._psibusy || this._psipending)) return;
        const version = ++this._psiversion;
        const previous = this.state;
        const panel = this.$("panel");
        const sale = this.$("sale"),
          alert = this.$("alert"),
          retry = this.$("retry");
        const status = this.$("panel", statusSelector);
        const loading = this.$("loading");
        this._psipending = true;
        this._psirefreshAt = Infinity;
        this._psilastForm = this.form();
        this.variant = id;
        clearTimeout(this._psiretryTimer);
        if (!same) {
          this._psiunmount();
          panel.hidden = true;
          status.textContent = "";
          this.$("withdraw").open = false;
          this._psireceipt();
          sale.hidden = alert.hidden = retry.hidden = true;
          loading.hidden = !this._psiprotected;
          loading.textContent = this._psiword("checking");
          if (this._psiprotected) this._psisuppress();
        }
        this.$("buy").disabled = true;
        try {
          const state = await this._psiavailability(id, force);
          if (!this._psimatchesSelection(version, id)) return;
          const theme = window.Shopify?.theme?.id;
          if (
            theme &&
            this.dataset.theme &&
            this.dataset.theme !== String(theme)
          )
            throw Error();
          if (theme) this.dataset.theme = String(theme);
          this.state = state;
          this._psiguarded = Boolean(
            state.plan ||
            state.mode === "blocked" ||
            (state.mode === "unmanaged" && this._psiprotected),
          );
          if (this._psiguarded) this._psisuppress();
          else {
            this._psirestore();
            if (state.mode === "native")
              this.removeAttribute("data-plan-required");
          }
          loading.hidden = !this._psiprotected || Boolean(state.plan);
          if (!loading.hidden)
            loading.textContent = this._psiword("unavailable");
          retry.hidden = loading.hidden;
          sale.hidden = !state.plan;
          alert.hidden = state.mail !== true;
          if (state.mail === true) this._psisignup();
          const units = this.$("units");
          if (units) {
            units.parentElement.hidden = state.requestedUnits !== true;
            if (!same || !state.requestedUnits) units.value = "";
          }
          this.$("wait-instead").hidden = sale.hidden || !!this._psichoice;
          if (this._psichoice)
            this._psichoice.hidden = sale.hidden || alert.hidden;
          panel.hidden = sale.hidden && alert.hidden;
          if (same && previous && changed(previous, state))
            status.textContent = this._psiword("changed");
          if (state.plan) {
            const terms =
              (state.amount
                ? state.amount + " " + this._psiword("each") + " "
                : "") +
              (this._psiword("terms", "Pay in full today. Expected ship date") +
                " ") +
              state.eta +
              ".";
            const output = this.$("terms");
            if (output.textContent !== terms) output.textContent = terms;
          }
          this.dataset.mounted = "true";
          this._psirefreshAt = performance.now() + 30000;
        } catch {
          if (!this._psimatchesSelection(version, id)) return;
          this.state = null;
          this.dataset.mounted = "error";
          panel.hidden = true;
          sale.hidden = alert.hidden = true;
          loading.hidden = retry.hidden = !this._psiprotected;
          loading.textContent = this._psiword("outage");
          this._psiretryTimer = setTimeout(() => {
            if (version === this._psiversion) this.variant = null;
          }, 30000);
        } finally {
          if (version === this._psiversion) {
            this._psipending = false;
            this._psiagree();
            this.$("buy").disabled = !this.state?.plan || this._psibusy;
          }
        }
      }
      _psisignup() {
        const name = this.$("signup-name"),
          consent = this.$("signup-consent");
        // The block setting only hides the two fields. The app's signup
        // route is used whenever the app offers one, so the buyer is told
        // about a confirmation email.
        if (this.dataset.signup === undefined || this._psioptions !== undefined)
          return;
        this._psioptions = null;
        const proxy = this.dataset.proxy;
        if (!signupOptions.has(proxy))
          signupOptions.set(
            proxy,
            this._psifetch(proxy + "/f/signup/config", {
              locale: document.documentElement.lang || "en",
            })
              .then((r) => r.json())
              .catch(() => null),
          );
        signupOptions.get(proxy).then((options) => {
          if (!options || typeof options !== "object") return;
          this._psioptions = options;
          const text = (value) =>
            typeof value === "string" && value.trim() ? value : "";
          // Text only. Nothing from the response becomes markup.
          if (name && options.name === true) {
            const label = text(options.text?.name);
            if (label) name.querySelector("span").textContent = label;
            name.hidden = false;
          }
          const terms = text(options.text?.consent);
          if (consent && options.consent === true && terms) {
            consent.querySelector("span").textContent = terms;
            consent.hidden = false;
          }
        });
      }
      async submit(buy) {
        const id = this.current(),
          version = this._psiversion,
          input = this._psiemail,
          units = this.$("units"),
          status = this.$("panel", statusSelector);
        if (
          this._psibusy ||
          this._psipending ||
          !this._psimatchesSelection(version, id) ||
          this.variant !== id ||
          (buy ? !this.state?.plan : this.state?.mail !== true) ||
          !this._psiagree(true, buy) ||
          (!buy && !input.reportValidity())
        )
          return;
        this._psibusy = true;
        const button = this.$(buy ? "buy" : "notify");
        button.disabled = true;
        try {
          if (buy) {
            const { plan, eta } = this.state;
            const pick = this._psipick;
            const latest = await this._psiavailability(id, true);
            if (!this._psimatchesSelection(version, id)) return;
            if (changed(this.state, latest)) {
              this._psipick = this._psisigned = null;
              this._psibusy = false;
              await this.update(true);
              return;
            }
            if (pick !== this._psipick || !this._psiagree(true)) return;
            const field = this.form()?.elements.namedItem("quantity");
            if (field?.reportValidity && !field.reportValidity()) return;
            const quantity = Number(field?.value ?? 1);
            if (!Number.isSafeInteger(quantity) || quantity < 1) {
              status.textContent = this._psiword("quantity");
              return;
            }
            const root = this.dataset.root.replace(/\/?$/, "/");
            const r = await this._psifetch(root + "cart/add.js", {
              items: [
                {
                  id,
                  quantity,
                  selling_plan: plan,
                  properties: {
                    _preorder_plan: plan,
                    "Expected shipment": eta,
                    // Display only. JSON omits the property when the block opts out.
                    Preorder: this._psiword("reminder"),
                  },
                },
              ],
            });
            const line = (await r.json()).items[0];
            if (!this._psimatchesSelection(version, id)) return;
            if (
              String(line.variant_id ?? line.id) !== id ||
              String(line.selling_plan_allocation?.selling_plan?.id) !== plan
            ) {
              status.textContent = this._psiword("unconfirmed");
              return;
            }
            const review = document.querySelector("prestockit-cart");
            if (review) return review.review(line.key, quantity, id, plan);
            location.assign(root + "checkout");
          } else {
            const email = input.value.trim();
            const options = this._psioptions;
            const nameField = this.$("signup-name"),
              consentField = this.$("signup-consent");
            const extras = options
              ? {
                  name:
                    (nameField &&
                      !nameField.hidden &&
                      nameField.querySelector("input").value.trim()) ||
                    undefined,
                  consent: Boolean(
                    consentField &&
                    !consentField.hidden &&
                    consentField.querySelector("input").checked,
                  ),
                  country: this.dataset.signup || undefined,
                }
              : null;
            const key =
              this.dataset.proxy + ":" + id + ":" + email.toLowerCase();
            // A different name or consent choice is a different request.
            const flight = key + (extras ? ":" + JSON.stringify(extras) : "");
            input.disabled = true;
            if (units) units.disabled = true;
            // Multiple copies of the app block can request the same alert.
            // Share only an in-flight response for the exact address and size.
            if (!requests.has(flight))
              requests.set(
                flight,
                this._psifetch(
                  this.dataset.proxy +
                    (extras ? "/f/signup" : "") +
                    "/subscribe",
                  {
                    ...extras,
                    id,
                    email,
                    requestedUnits:
                      (this.state.requestedUnits === true && +units?.value) ||
                      undefined,
                    locale: document.documentElement.lang || "en",
                    version: 2,
                    previousReceipt: receipts.get(key),
                  },
                )
                  .then((r) => r.json().catch(() => null))
                  .finally(() => requests.delete(flight)),
              );
            const data = await requests.get(flight);
            // A current backend validates the earlier capability and returns
            // a fresh code for a new cycle. Older servers send neutral codes
            // for duplicates, so keep the first one for that address.
            // With double opt-in nothing exists to withdraw until the buyer
            // opens the emailed link, so no code is shown.
            const confirm = data?.confirm === true;
            if (
              !confirm &&
              typeof data?.receipt === "string" &&
              (data.receiptCurrent === true || !receipts.has(key))
            )
              receipts.set(key, data.receipt);
            if (this._psimatchesSelection(version, id)) {
              input.value = "";
              if (units) units.value = "";
              if (nameField) nameField.querySelector("input").value = "";
              if (consentField)
                consentField.querySelector("input").checked = false;
              this._psireceipt(receipts.get(key));
              this.$("withdraw").open = receipts.has(key);
              const check = this._psioptions?.text?.check;
              status.textContent =
                confirm && typeof check === "string" && check.trim()
                  ? check
                  : this._psiword(confirm ? "confirm" : "received");
            }
          }
        } catch {
          if (this._psimatchesSelection(version, id)) {
            if (buy) {
              this._psipick = this._psisigned = null;
              this._psiagree();
            }
            status.textContent = this._psiword(buy ? "cart" : "unsaved");
          }
        } finally {
          if (!buy) {
            input.disabled = false;
            if (units) units.disabled = false;
          }
          button.disabled = false;
          this._psibusy = false;
        }
      }
    },
  );
}
