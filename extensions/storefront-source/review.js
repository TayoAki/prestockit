// Optional review of a buyer's current cart. Native checkout buttons and
// existing lines are never altered on discovery, review or validation.
if (!customElements.get("prestockit-cart")) {
  const require = (valid) => {
    // All checks share a local catch and the same localized message.
    if (!valid) throw valid;
  };
  const string = JSON.stringify,
    integer = Number.isSafeInteger;
  // Keep the write lock across embed replacement or a dialog reopen.
  let writing;
  async function read(path, body) {
    const r = await fetch(path, {
      method: body && "POST",
      body: string(body),
      headers: {
        "Content-Type": "application/json",
      },
      cache: "no-store",
      referrerPolicy: "no-referrer",
      mode: "same-origin",
      redirect: "error",
      signal: AbortSignal.timeout(8500),
    });
    require(r.ok);
    return r.json();
  }
  const dawn = ["cart-drawer", "cart-icon-bubble"];
  const panel = "[data-cart-panel]";
  const drawers =
    "cart-drawer.active,.vq-drawer.is-open:not(.is-busy)[data-cart-drawer] " +
    panel;
  // Before mutating or continuing, compare two complete GET snapshots. The
  // change response can omit product metadata and payment display fields
  // present on cart.js. Compare their shared commercial fields after a write.
  const fingerprintOf = (c, after) =>
    string([
      after
        ? c.items.map((i) => [
            i.key,
            i.variant_id,
            i.quantity,
            i.properties,
            i.selling_plan_allocation?.selling_plan?.id,
            i.price,
            i.final_line_price,
            i.discounts,
            i.total_discount,
          ])
        : [c.items, c.cart_level_discount_applications, c.total_discount],
      c.currency,
      c.total_price,
    ]);
  const id = ({ variant_id }) => {
    require(
      (integer(variant_id) || typeof variant_id === "string") &&
        /^[1-9]\d{0,23}$/.test(variant_id),
    );
    return variant_id + "";
  };
  const marker = "button[type=button][data-psi-review]";
  const hash = "#prestockit-review";
  const all = (selector) => document.querySelectorAll(selector);
  customElements.define(
    "prestockit-cart",
    class extends HTMLElement {
      connectedCallback() {
        let ticket, timer, observer;
        function clear() {
          clearTimeout(timer);
          ticket = null;
        }
        this._psiclear = () => {
          clear();
          observer?.disconnect();
          if (observer) for (const node of all(marker)) node.remove();
        };
        timer = setTimeout(() => {
          if (all("prestockit-cart").length !== 1) return;
          let active,
            expected = [];
          const d = this.dataset;
          const path = d.root.replace(/\/?$/, "/");
          const root = path + "cart";
          const [dialog] = this.children;
          // Keep the control order in sync with blocks/cart-review.liquid.
          const [, message, list, template, pay, refresh, , close] =
            dialog.children;
          const [rowTemplate, buttonTemplate] = template.content.children;
          // Nested drawers such as Vaquxy trap Tab and Escape on document.
          // Dawn closes on keyup. Keep Escape inside this dialog until
          // release so the same press cannot also close the parent drawer.
          dialog.onkeydown = dialog.onkeyup = (e) => {
            e.stopPropagation();
            if (e.key === "Escape") {
              if (e.type === "keyup") dialog.close();
              else e.preventDefault();
            }
          };
          // close is queued. Reopening before it fires starts a new check.
          dialog.onclose = () => {
            if (!dialog.open) clear();
          };
          close.onclick = () => dialog.close();
          refresh.onclick = () => check();
          this.review = (...args) => {
            expected = args;
            dialog.showModal();
            return check();
          };

          const mount = (focus) => {
            let next;
            for (const button of all("button[name=checkout]")) {
              // Accept only Shopify's editor query on the localized cart action.
              if (
                button.form?.action.replace(/\?oseid=[^?&#]+$/, "") !==
                location.origin + root
              )
                continue;
              let trigger = button.previousElementSibling;
              if (!trigger?.matches(marker)) {
                trigger = buttonTemplate.cloneNode(true);
                button.before(trigger);
              }
              if (button.closest(drawers)) next = button;
              trigger.onclick = () => this.review();
              // A hidden Dawn notification can still have layout width.
              // Stop as soon as a control or the buyer has taken focus.
              if (focus && document.activeElement === document.body)
                trigger.focus();
            }
            // Dawn replaces the checkout control on a confirmed quantity edit.
            // Class changes also detect a drawer reopening without a rerender.
            // Only a new active control can launch another read.
            if (active !== next && (active = next)) check();
          };
          observer = new MutationObserver(() => mount());
          observer.observe(document.body, {
            subtree: true,
            childList: true,
            attributeFilter: ["class"],
          });
          mount(location.hash === hash);
          async function check(action, previous) {
            const token = (ticket = {});
            const current = () => ticket === token && (!action || dialog.open);
            clearTimeout(timer);

            refresh.disabled = true;
            pay.hidden = true;
            list.replaceChildren();
            message.textContent = d.wait;
            try {
              require(
                /^\/(apps|a|tools|community)\/[\w-]+(\/f\/markets\/c\/[A-Z]{2})?$/.test(
                  d.proxy,
                ),
              );
              const cart = () => read(root + ".js");
              const snapshot = await cart();
              if (!current()) return;
              const { items, total_discount } = snapshot;
              const variants = [...new Set(items.map(id))];
              require(
                variants.length <= 50 &&
                  new Set(items.map((l) => l.key)).size === items.length,
              );
              if (!variants.length) return (message.textContent = d.empty);
              const start = performance.now();
              // No cart keys, customer values, line properties or totals go to the app.
              const { serverNow: now, variants: status } = await read(
                d.proxy + "/cart",
                {
                  version: 2,
                  variants,
                },
              );

              require(
                integer(now) && now > 0 && status.length === variants.length,
              );
              const fingerprint = fingerprintOf(snapshot);
              if (action) require(fingerprint === fingerprintOf(await cart()));
              if (!current()) return;
              const fmt = new Intl.NumberFormat(
                document.documentElement.lang || "en",
                {
                  style: "currency",
                  currency: snapshot.currency,
                  currencyDisplay: "code",
                },
              );
              const money = (n) => {
                require(integer(n) && n >= 0);
                return fmt.format(
                  n /
                    10 **
                      Math.max(2, fmt.resolvedOptions().maximumFractionDigits),
                );
              };
              // Shopify's legacy discounts array includes cart-wide shares too.
              // Pair the line subtotal with direct allocations only. The cart
              // total and aggregate savings already include all allocations.
              const discounts = (apps = [], line) =>
                apps
                  .map((app) => {
                    const title = (line ? app.discount_application : app).title;
                    require(title.trim());
                    return (
                      "\n" +
                      (line ? d.psiItem : d.psiCart) +
                      " · " +
                      title +
                      " · " +
                      money(line ? app.amount : app.total_allocated_amount)
                    );
                  })
                  .join("");
              let ttl = 30000;
              let stale, removable;
              let matched;
              for (const line of items) {
                const variant = id(line);
                const { key, quantity, properties, handle } = line;
                // Every distinct cart variant must match a state. With equal
                // counts, a duplicate reply leaves another variant unmatched.
                const state = status.find((s) => s.id === variant);
                const plan = line.selling_plan_allocation?.selling_plan;
                const marked = properties?._preorder_plan;
                const active = state.mode === "preorder";
                if (!active)
                  require(
                    ["native", "alert", "unmanaged", "blocked"].includes(
                      state.mode,
                    ) &&
                      state.plan == null &&
                      state.eta == null &&
                      state.ends == null,
                  );
                if (
                  !active &&
                  state.mode !== "blocked" &&
                  !marked &&
                  !/^Preorder · ships \d{4}-\d\d-\d\d$/.test(plan?.name)
                )
                  continue;
                require(
                  key?.startsWith(variant + ":") &&
                    /^\d+:[\w-]+$/.test(key) &&
                    integer(quantity) &&
                    quantity > 0,
                );
                const dispatch = Date.parse(state.eta + "T12:00Z");
                const deadline = state.ends ?? dispatch;
                if (active)
                  require(
                    typeof state.plan === "string" &&
                      /^\d+$/.test(state.plan) &&
                      new Date(dispatch).toISOString().slice(0, 10) ===
                        state.eta &&
                      integer(deadline) &&
                      deadline <= dispatch,
                  );
                const remaining = deadline - now - performance.now() + start;
                const valid =
                  active &&
                  remaining > 0 &&
                  String(plan?.id) === state.plan &&
                  marked === state.plan &&
                  properties["Expected shipment"] === state.eta;
                const row = rowTemplate.cloneNode(true);
                const [name, details, link, remove] = row.children;
                name.textContent =
                  line.title +
                  " × " +
                  quantity +
                  " · " +
                  money(line.final_line_price) +
                  discounts(line.line_level_discount_allocations, true);
                // A deposit plan (features/deposits) is not paid in full
                // today. The app marks its plans in the description.
                details.textContent = valid
                  ? (/balance due/.test(plan.description) ? d.part : d.terms) +
                    " " +
                    state.eta
                  : d.stale;
                if (!handle || handle.includes("/") || /^\.+$/.test(handle))
                  link.remove();
                else
                  link.href =
                    path +
                    "products/" +
                    encodeURIComponent(handle) +
                    "?variant=" +
                    variant;
                if (valid) {
                  matched ||=
                    key === expected[0] &&
                    quantity >= expected[1] &&
                    variant === expected[2] &&
                    state.plan === expected[3];
                  ttl = Math.min(ttl, remaining);
                } else {
                  stale = true;
                  if (action === key) removable = true;

                  remove.hidden = false;
                  remove.onclick = () => check(key, fingerprint);
                }
                list.append(row);
              }
              let total =
                d.total +
                " · " +
                money(snapshot.total_price) +
                discounts(snapshot.cart_level_discount_applications);
              if (total_discount)
                total += "\n" + d.savings + " · " + money(total_discount);
              const changed = () => {
                message.textContent = d.changed;
                pay.hidden = true;
              };
              message.textContent = list.childElementCount ? total : d.empty;
              const ready = matched && !stale;
              if (
                (expected[1] && !matched && !stale) ||
                (action && previous !== fingerprint)
              )
                return changed();
              if (action === true) {
                if (ready) location.href = path + "checkout";
                else changed();
                return;
              }
              if (action) {
                if (!removable) return changed();
                // Never allow a second removal while Shopify processes the first.
                list.replaceChildren();
                if (writing) return changed();
                message.textContent = d.wait;
                writing = true;
                try {
                  // Only ask for sections for known, active drawers outside
                  // the full cart. Other controls on that page would go stale.
                  const source = active?.closest(drawers);
                  const vq = source?.matches(panel);
                  const sections =
                    location.pathname !== root &&
                    (vq
                      ? [dawn[0]]
                      : source?.getSectionsToRender?.().map((s) => s.id) +
                          "" ===
                          dawn + "" &&
                        all("#cart-icon-bubble").length === 1 &&
                        dawn);
                  const result = await read(root + "/change.js", {
                    id: action,
                    quantity: 0,
                    ...(sections && { sections, sections_url: root }),
                  });
                  // Always re-read Shopify after a successful write. A missing
                  // section or a different cart can never authorize a second POST.
                  const updated = await cart();
                  for (const data of [result, updated])
                    require(data.items.every((l) => l.key !== action));
                  if (!current()) return;
                  if (
                    sections &&
                    source === all(drawers)[0] &&
                    fingerprintOf(result, true) ===
                      fingerprintOf(updated, true) &&
                    sections.every((s) => result.sections?.[s])
                  ) {
                    try {
                      if (vq) {
                        // Vaquxy listens on the document. Keep its open layer
                        // and delegated handlers; replace only Shopify's panel.
                        // Parse the returned native section off-document. Only accept
                        // the expected panel with the fresh cart's keys and quantities.
                        const fragment = template.cloneNode(false);
                        fragment.innerHTML = result.sections[dawn[0]];
                        const fresh = fragment.content.querySelector(panel);
                        const count = updated.item_count;
                        const close = fresh.querySelector(".vq-drawer__close");
                        const lines = fresh.querySelectorAll("[data-line]");
                        require(
                          close &&
                            !/(<script|<iframe|<object|<embed|\son\w+=|javascript:)/i.test(
                              fresh.outerHTML,
                            ) &&
                            fresh.dataset.count === count + "" &&
                            lines.length === updated.items.length &&
                            updated.items.every(
                              ({ key, quantity }, i) =>
                                lines[i].dataset.key === key &&
                                lines[i].querySelector("[data-qty-input]")
                                  .value ===
                                  quantity + "",
                            ),
                        );
                        source.replaceWith(fresh);
                        for (const badge of all("[data-cart-count]")) {
                          badge.textContent = count;
                          badge.hidden = !count;
                        }
                        dialog.close();
                        close.focus();
                        return;
                      }
                      source.renderContents(result);
                      source.classList.toggle(
                        "is-empty",
                        !updated.items.length,
                      );
                      dialog.close();
                      // The previous focus trap points to removed controls.
                      // Dawn's own helper binds Tab to the replacement controls.
                      trapFocus(source, source.querySelector(".drawer__close"));
                      return;
                    } catch {}
                  }

                  // Unknown drawer, partial response, or renderer failure.
                  if (location.pathname !== root) location.href = root + hash;
                  else {
                    // Keep the active preview query. A different URL followed by
                    // reload would race navigation and lose the focus fragment.
                    location.hash = hash;
                    location.reload();
                  }
                } finally {
                  writing = false;
                }
                return;
              }
              pay.hidden = !ready;
              pay.onclick = () => check(true, fingerprint);
              timer = setTimeout(changed, ttl);
            } catch {
              if (current()) {
                list.replaceChildren();
                message.textContent = d.error;
              }
            } finally {
              if (current()) refresh.disabled = false;
            }
          }
        });
      }
      disconnectedCallback() {
        this._psiclear();
      }
    },
  );
}
