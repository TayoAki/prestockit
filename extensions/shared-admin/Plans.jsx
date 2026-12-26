/** @jsxImportSource preact */
import "@shopify/ui-extensions/preact";
import { render } from "preact";
import { useState, useEffect, useRef } from "preact/hooks";

/**
 * @typedef {import("@shopify/ui-extensions/admin.product-details.action.render").Api |
 * import("@shopify/ui-extensions/admin.product-purchase-option.action.render").Api |
 * import("@shopify/ui-extensions/admin.product-variant-purchase-option.action.render").Api} ProductAction
 */

/** @param {ProductAction} api */
export default function mount(api) {
  render(
    <Plans resource={api.data.selected[0]?.id} close={() => api.close()} />,
    document.body,
  );
}

/** @param {{resource?:string,close:()=>void}} props */
function Plans({ resource, close }) {
  const [results, setResults] = useState(null),
    [selected, select] = useState(""),
    [date, setDate] = useState(""),
    [name, setName] = useState(""),
    [capacity, setCapacity] = useState(false),
    [channels, setChannels] = useState(false),
    [stale, setStale] = useState(false),
    [busy, setBusy] = useState(false),
    [message, setMessage] = useState(""),
    [error, setError] = useState("");
  const lock = useRef(false);
  const item = results?.variants.find((i) => i.id === selected);
  const draft = item?.draft;
  const readyDate =
    /^\d{4}-\d{2}-\d{2}$/.test(date) &&
    Date.parse(date + "T12:00Z") > Date.now() &&
    new Date(date + "T12:00Z").toISOString().slice(0, 10) === date;
  const saved = draft && draft.date === date && draft.name === name.trim();
  const confirmed = saved && readyDate && channels && capacity && !stale;
  function resetChecks() {
    setCapacity(false);
    setChannels(false);
  }
  function choose(i) {
    select(i?.id || "");
    setDate(i?.plan ? "" : i?.draft?.date || "");
    setName(i?.draft?.name || "");
    resetChecks();
    setMessage("");
  }
  async function run(action) {
    if (lock.current || (stale && action !== "sync")) return;
    if (["protect", "publish"].includes(action) && !confirmed) return;
    lock.current = true;
    setBusy(true);
    setError("");
    setMessage("");
    try {
      const res = await fetch("/admin/plans", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          resource,
          action,
          ...(action !== "sync" ? { id: selected } : {}),
          ...(["protect", "publish"].includes(action)
            ? { date, capacity, channels, revision: draft.revision }
            : {}),
          ...(action === "saveDraft"
            ? {
                name: name.trim(),
                date,
                revision: draft?.revision ?? item?.deletedRevision ?? 0,
              }
            : {}),
          ...(action === "changeDate" ? { date } : {}),
          ...(["pause", "changeDate"].includes(action)
            ? { plan: item.plan, previous: item.eta }
            : {}),
        }),
      });
      if (!res.ok) {
        const denial = await res.json().catch(() => ({}));
        if (res.status === 403 || res.status === 401) setResults(null);
        const reason = {
          placement_required:
            "Open PreStockIt to check placement. Exactly one visible preorder block is required on this product template.",
          placement_unavailable:
            "Shopify could not confirm block placement. Check your template and try again.",
          launch_conflict:
            "Ask the store owner to cancel the scheduled start for this product in PreStockIt first.",
          unowned_protection:
            "Review checkout protection for every variant before publishing.",
          draft_conflict:
            "Inventory, policy or your draft changed. Copy your edits, refresh, and save the current draft again.",
          ineligible:
            "Review inventory, purchase options and all sibling variants in PreStockIt.",
          capacity_required:
            "Confirm you can fulfill every order and review channel changes.",
          // features/channels: a first publication needs a confirmed
          // channel check from the last 24 hours. The check lives in the app.
          channels_check_required:
            "Open PreStockIt, check this product under “Channels, wholesale and bundles” and confirm its warnings, then publish. The check is valid for 24 hours.",
        }[denial.error];
        if (reason) throw new Error(reason);
        throw new Error(
          denial.error === "agreement_required"
            ? "Open PreStockIt and finish store setup."
            : denial.error === "billing_access"
              ? "Check your plan in PreStockIt."
              : res.status === 403
                ? "Product and purchase option permissions are required."
                : "Refresh to verify the current Shopify settings before retrying.",
        );
      }
      const data = await res.json();
      if (action === "saveDraft" && data.draft) {
        const revised = { ...item, draft: data.draft };
        setResults({
          ...results,
          variants: results.variants.map((i) =>
            i.id === selected ? revised : i,
          ),
        });
        choose(revised);
        setMessage("Draft saved. No storefront changes.");
        return;
      }
      if (!Array.isArray(data.variants))
        throw new Error("Open PreStockIt to complete onboarding.");
      setResults(data);
      setStale(false);
      choose(data.variants.find((i) => i.id === selected) || data.variants[0]);
      setMessage(
        {
          protect: "Protection applied to the entire product.",
          restore: "Ordinary checkout restored.",
          pause: "Plan removed. Existing orders are unchanged.",
          publish: "Preorder published.",
          changeDate: "Ship date updated for new orders only.",
        }[action] || "",
      );
    } catch (e) {
      setStale(true);
      resetChecks();
      setError(e.message || "Unable to load plans. Refresh to retry.");
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  useEffect(() => {
    run("sync");
  }, [resource]);
  let hint = "",
    action = "",
    label = "";
  if (item) {
    if (!results.canEdit)
      hint =
        "Read only. Ask the store owner for product and purchase option permissions.";
    else if (item.pending)
      hint = "Publication pending. Refresh before making changes.";
    else if (item.plan) {
      action = "pause";
      label = "Remove preorder";
      hint = !item.owned
        ? "Checkout protection ownership is unverified. This removes the plan for future orders only."
        : "This stops future sales under this plan. Existing orders keep their original terms.";
    } else if (item.has_group !== 0)
      hint = "Check other purchase options in Shopify before creating a plan.";
    else if (item.planonly && !item.owned)
      hint =
        "Checkout protection ownership is unverified. Review purchase options in Shopify before publishing.";
    else if (item.planonly && item.owned && item.policy === "DENY") {
      if (results.canRestore) action = "restore";
      label = "Restore ordinary checkout";
      hint =
        "All variants must have overselling off and no active plans. To offer preorders instead, turn on Continue selling when out of stock in Shopify and refresh.";
    } else if (!results.allowed)
      hint = "Open PreStockIt to verify your free plan.";
    else if (item.stock > 0)
      hint = "This variant is in stock. Preorders are for sold-out variants.";
    else if (!item.planonly && item.policy === "DENY") {
      action = "protect";
      label = "Require selling plan";
      hint =
        "This affects every variant and can remove products from other sales channels. Check all sizes are sold out. Protection does not publish your draft.";
    } else if (!item.planonly)
      hint =
        "Turn off Continue selling when out of stock on all variants before protecting checkout.";
    else if (item.policy !== "CONTINUE")
      hint =
        "Enable Continue selling when out of stock on this variant, then refresh.";
    else {
      action = "publish";
      label = "Publish preorder";
      hint =
        "Buyers pay in full at checkout. Fulfillment is scheduled for noon UTC on the ship date.";
    }
  }
  const enrolling = action === "publish" || action === "protect";
  return (
    <s-admin-action heading="Manage preorders">
      <s-stack gap="base">
        {error && <s-banner tone="critical">{error}</s-banner>}
        {message && <s-banner tone="success">{message}</s-banner>}
        {busy && <s-text>Checking Shopify…</s-text>}
        {results && !item && (
          <s-text>
            No eligible active variants were found. Check product status and
            refresh.
          </s-text>
        )}
        {item && (
          <>
            <s-select
              label="Variant"
              value={selected}
              disabled={busy || stale}
              onChange={(e) =>
                choose(
                  results.variants.find((i) => i.id === e.currentTarget.value),
                )
              }
            >
              {results.variants.map((i) => (
                <s-option key={i.id} value={i.id}>
                  {i.title}
                  {i.sku ? " · " + i.sku : ""}
                </s-option>
              ))}
            </s-select>
            <s-text>
              {item.plan ? "Ships " + item.eta : "No active PreStockIt plan"} ·{" "}
              {item.stock ?? "Unknown quantity"} available
            </s-text>
            <s-text>{hint}</s-text>
            {enrolling && (
              <s-text-field
                label="Campaign name"
                value={name}
                disabled={busy || stale}
                maxLength={120}
                onInput={(e) => {
                  setName(e.currentTarget.value);
                  resetChecks();
                }}
              />
            )}
            {(enrolling ||
              (action === "pause" &&
                item.owned &&
                results.allowed &&
                item.stock <= 0 &&
                item.policy === "CONTINUE")) && (
              <s-date-field
                label={
                  action === "pause"
                    ? "New ship date for future orders"
                    : "Expected ship date"
                }
                value={date}
                disabled={busy || stale}
                onInput={(e) => {
                  setDate(e.currentTarget.value);
                  resetChecks();
                }}
                onChange={(e) => {
                  setDate(e.currentTarget.value);
                  resetChecks();
                }}
              />
            )}
            {enrolling && (
              <>
                {draft && (
                  <s-text>
                    Draft revision {draft.revision} ·{" "}
                    {new Date(draft.saved).toLocaleString()}
                  </s-text>
                )}
                {readyDate && (
                  <s-text>
                    {item.price != null && item.currency
                      ? item.price + " " + item.currency + " per item. "
                      : ""}
                    Pay in full today. Expected ship date {date}.
                  </s-text>
                )}
                <s-button
                  disabled={busy || stale || !readyDate || !name.trim()}
                  onClick={() => run("saveDraft")}
                >
                  Save draft
                </s-button>
                {saved && readyDate && (
                  <>
                    <s-checkbox
                      label="I can fulfill every accepted preorder. There is no quantity limit."
                      checked={capacity}
                      disabled={busy || stale}
                      onChange={(e) => setCapacity(e.currentTarget.checked)}
                    />
                    <s-checkbox
                      label="I reviewed all variants and sales channels. I may need to republish on other channels."
                      checked={channels}
                      disabled={busy || stale}
                      onChange={(e) => setChannels(e.currentTarget.checked)}
                    />
                  </>
                )}
              </>
            )}
          </>
        )}
        {action === "pause" &&
          item.owned &&
          item.stock <= 0 &&
          item.policy === "CONTINUE" &&
          results.allowed &&
          date && (
            <s-button
              disabled={busy || stale || date === item.eta || !readyDate}
              onClick={() => run("changeDate")}
            >
              Update date for new orders
            </s-button>
          )}
        <s-button disabled={busy} onClick={() => run("sync")}>
          Refresh
        </s-button>
      </s-stack>
      {action && (
        <s-button
          slot="primary-action"
          tone={action === "pause" ? "critical" : "auto"}
          disabled={busy || stale || (enrolling && !confirmed)}
          onClick={() => run(action)}
        >
          {label}
        </s-button>
      )}
      <s-button slot="secondary-actions" disabled={busy} onClick={close}>
        Close
      </s-button>
    </s-admin-action>
  );
}
