if (!customElements.get("stock-options")) {
  // Shopify can replace the whole section on variant changes. Share
  // receipts only within this document, never in attributes or storage.
  const json = "application/json";
  const statusSelector = " [role=status]";
  const receipts = new Map();
  const requests = new Map();
  // The app's signup options (first name, marketing consent, confirmation
  // email) live in signup.js. It is requested once, the first time a restock
  // alert form is shown, so pages without one never load it.
  let signupAsked;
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
      _psiword(key) {
        const value = this.getAttribute("data-msg-" + key);
        // A word the block does not carry is undefined, never null: the
        // cart request then omits the optional reminder property.
        return !value || /{{|Translation missing/.test(value)
          ? this.getAttribute("data-en-" + key) || undefined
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
        const sectionId = this.dataset.section;
        const section = this.closest(".shopify-section");
        return (
          document.getElementById("product-form-" + sectionId) ||
          document.getElementById("ProductForm-" + sectionId) ||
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
        // Liquid prints one of two: the full charge, or, for a plan with a
        // deposit, the whole sentence (deposit today, balance and its date).
        const prices = block.querySelectorAll(
          '[data-full-charge="' + plan + '"],[data-part="' + plan + '"]',
        );
        const amount = prices.length === 1 && prices[0].textContent.trim();
        if (!amount) throw Error();
        return prices[0].dataset.part
          ? amount
          : amount + " " + this._psiword("each") + " " + this._psiword("terms");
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
        const block = this;
        const button = block.$("remove");
        const status = block.$("withdraw", statusSelector);
        const receipt = block._psicode.value.trim();
        const id = block.variant;
        if (!receipt) {
          status.textContent = block._psiword("required");
          block._psicode.focus();
          return;
        }
        button.disabled = true;
        try {
          await block._psifetch(block.dataset.proxy + "/withdraw", { receipt });
          for (const [key, code] of receipts) {
            if (code === receipt) receipts.delete(key);
          }
          if (id === block.variant && block._psicode.value.trim() === receipt) {
            block._psireceipt();
            status.textContent = block._psiword("removed");
          }
        } catch {
          if (id === block.variant)
            status.textContent = block._psiword("failed");
        } finally {
          button.disabled = false;
        }
      }
      async update(force = false) {
        const block = this;
        const id = block.current();
        const same =
          block.variant === id && block._psilastForm === block.form();
        if (!same) block._psipick = block._psisigned = null;
        block._psiagree();
        if (same && (!force || block._psibusy || block._psipending)) return;
        const version = ++block._psiversion;
        const previous = block.state;
        const panel = block.$("panel");
        const sale = block.$("sale"),
          alert = block.$("alert"),
          retry = block.$("retry");
        const status = block.$("panel", statusSelector);
        const loading = block.$("loading");
        block._psipending = true;
        block._psirefreshAt = Infinity;
        block._psilastForm = block.form();
        block.variant = id;
        clearTimeout(block._psiretryTimer);
        if (!same) {
          block._psiunmount();
          panel.hidden = true;
          status.textContent = "";
          block.$("withdraw").open = false;
          block._psireceipt();
          sale.hidden = alert.hidden = retry.hidden = true;
          loading.hidden = !block._psiprotected;
          loading.textContent = block._psiword("checking");
          if (block._psiprotected) block._psisuppress();
        }
        block.$("buy").disabled = true;
        try {
          const state = await block._psiavailability(id, force);
          if (!block._psimatchesSelection(version, id)) return;
          const theme = window.Shopify?.theme?.id;
          if (
            theme &&
            block.dataset.theme &&
            block.dataset.theme !== String(theme)
          )
            throw Error();
          if (theme) block.dataset.theme = String(theme);
          block.state = state;
          block._psiguarded = Boolean(
            state.plan ||
            state.mode === "blocked" ||
            (state.mode === "unmanaged" && block._psiprotected),
          );
          if (block._psiguarded) block._psisuppress();
          else {
            block._psirestore();
            if (state.mode === "native")
              block.removeAttribute("data-plan-required");
          }
          loading.hidden = !block._psiprotected || Boolean(state.plan);
          if (!loading.hidden)
            loading.textContent = block._psiword("unavailable");
          retry.hidden = loading.hidden;
          sale.hidden = !state.plan;
          alert.hidden = state.mail !== true;
          // The app says when it has signup options (features/signup). Without
          // that answer no script is added and no request is made.
          if (
            state.mail === true &&
            state.signup === true &&
            block.dataset.signupSrc
          )
            if (window.PreStockItSignup) window.PreStockItSignup(block);
            else if (!signupAsked) {
              signupAsked = true;
              document.head.append(
                Object.assign(document.createElement("script"), {
                  src: block.dataset.signupSrc,
                }),
              );
            }
          const units = block.$("units");
          if (units) {
            units.parentElement.hidden = state.requestedUnits !== true;
            if (!same || !state.requestedUnits) units.value = "";
          }
          block.$("wait-instead").hidden = sale.hidden || !!block._psichoice;
          if (block._psichoice)
            block._psichoice.hidden = sale.hidden || alert.hidden;
          panel.hidden = sale.hidden && alert.hidden;
          if (same && previous && changed(previous, state))
            status.textContent = block._psiword("changed");
          if (state.plan) {
            const terms =
              (state.amount || block._psiword("terms")) + " " + state.eta + ".";
            const output = block.$("terms");
            if (output.textContent !== terms) output.textContent = terms;
          }
          block.dataset.mounted = "true";
          block._psirefreshAt = performance.now() + 30000;
        } catch {
          if (!block._psimatchesSelection(version, id)) return;
          block.state = null;
          block.dataset.mounted = "error";
          panel.hidden = true;
          sale.hidden = alert.hidden = true;
          loading.hidden = retry.hidden = !block._psiprotected;
          loading.textContent = block._psiword("outage");
          block._psiretryTimer = setTimeout(() => {
            if (version === block._psiversion) block.variant = null;
          }, 30000);
        } finally {
          if (version === block._psiversion) {
            block._psipending = false;
            block._psiagree();
            block.$("buy").disabled = !block.state?.plan || block._psibusy;
          }
        }
      }
      async submit(buy) {
        const block = this;
        const id = block.current(),
          version = block._psiversion,
          input = block._psiemail,
          units = block.$("units"),
          status = block.$("panel", statusSelector);
        if (
          block._psibusy ||
          block._psipending ||
          !block._psimatchesSelection(version, id) ||
          block.variant !== id ||
          (buy ? !block.state?.plan : block.state?.mail !== true) ||
          !block._psiagree(true, buy) ||
          (!buy && !input.reportValidity())
        )
          return;
        block._psibusy = true;
        const button = block.$(buy ? "buy" : "notify");
        button.disabled = true;
        try {
          if (buy) {
            const { plan, eta } = block.state;
            const pick = block._psipick;
            const latest = await block._psiavailability(id, true);
            if (!block._psimatchesSelection(version, id)) return;
            if (changed(block.state, latest)) {
              block._psipick = block._psisigned = null;
              block._psibusy = false;
              await block.update(true);
              return;
            }
            if (pick !== block._psipick || !block._psiagree(true)) return;
            const field = block.form()?.elements.namedItem("quantity");
            if (field?.reportValidity && !field.reportValidity()) return;
            const quantity = Number(field?.value ?? 1);
            if (!Number.isSafeInteger(quantity) || quantity < 1) {
              status.textContent = block._psiword("quantity");
              return;
            }
            const root = block.dataset.root.replace(/\/?$/, "/");
            const r = await block._psifetch(root + "cart/add.js", {
              items: [
                {
                  id,
                  quantity,
                  selling_plan: plan,
                  properties: {
                    _preorder_plan: plan,
                    "Expected shipment": eta,
                    // Display only. JSON omits the property when the block opts out.
                    Preorder: block._psiword("reminder"),
                  },
                },
              ],
            });
            const line = (await r.json()).items[0];
            if (!block._psimatchesSelection(version, id)) return;
            if (
              String(line.variant_id ?? line.id) !== id ||
              String(line.selling_plan_allocation?.selling_plan?.id) !== plan
            ) {
              status.textContent = block._psiword("unconfirmed");
              return;
            }
            const review = document.querySelector("prestockit-cart");
            if (review) return review.review(line.key, quantity, id, plan);
            location.assign(root + "checkout");
          } else {
            const email = input.value.trim();
            // Set by signup.js once the app has answered with its options.
            const signup = block.signup;
            const extras = signup?.extras();
            const key =
              block.dataset.proxy + ":" + id + ":" + email.toLowerCase();
            // A different name or consent choice is a different request.
            const flight = key + (extras ? ":" + JSON.stringify(extras) : "");
            input.disabled = true;
            if (units) units.disabled = true;
            // Multiple copies of the app block can request the same alert.
            // Share only an in-flight response for the exact address and size.
            if (!requests.has(flight))
              requests.set(
                flight,
                block
                  ._psifetch(
                    block.dataset.proxy +
                      (extras ? "/f/signup" : "") +
                      "/subscribe",
                    {
                      ...extras,
                      id,
                      email,
                      requestedUnits:
                        (block.state.requestedUnits === true &&
                          +units?.value) ||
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
            if (block._psimatchesSelection(version, id)) {
              input.value = "";
              if (units) units.value = "";
              signup?.clear();
              block._psireceipt(receipts.get(key));
              block.$("withdraw").open = receipts.has(key);
              status.textContent =
                (confirm && signup?.check) ||
                block._psiword(confirm ? "confirm" : "received");
            }
          }
        } catch {
          if (block._psimatchesSelection(version, id)) {
            if (buy) {
              block._psipick = block._psisigned = null;
              block._psiagree();
            }
            status.textContent = block._psiword(buy ? "cart" : "unsaved");
          }
        } finally {
          if (!buy) {
            input.disabled = false;
            if (units) units.disabled = false;
          }
          button.disabled = false;
          block._psibusy = false;
        }
      }
    },
  );
}
