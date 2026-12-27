/** @jsxImportSource preact */
import "@shopify/ui-extensions/preact";
import { render } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { APP_URL } from "./config.js";
import {
  createClient,
  createManager,
  hasPlanLine,
  reasonKey,
  refundKind,
} from "./client.js";

export default function block() {
  render(<ManagePreorder api={shopify} />, document.body);
}

/**
 * @typedef {import("@shopify/ui-extensions/customer-account.order-status.block.render").Api} Api
 * @typedef {import("./client.js").State} State
 */

/**
 * Follow a Shopify signal without depending on a signals runtime.
 * @template T
 * @param {{value: T, subscribe: (fn: (value: T) => void) => () => void}} signal
 * @returns {T}
 */
function useSignalValue(signal) {
  const [value, setValue] = useState(signal.value);
  useEffect(() => {
    setValue(signal.value);
    return signal.subscribe(setValue);
  }, [signal]);
  return value;
}

/** @param {{api: Api}} props */
function ManagePreorder({ api }) {
  const order = useSignalValue(api.order);
  const auth = useSignalValue(api.authenticationState);
  // Drop the whole view, including private links and confirmation controls,
  // as soon as Shopify changes the order or the authentication level.
  if (!order?.id) return null;
  return (
    <OrderView
      key={order.id + ":" + auth}
      api={api}
      orderId={order.id}
      auth={auth}
    />
  );
}

/** @param {{api: Api, orderId: string, auth: Api["authenticationState"]["value"]}} props */
function OrderView({ api, orderId, auth }) {
  const [state, setState] = useState(/** @type {State|null} */ (null));
  const manager = useRef(
    /** @type {ReturnType<typeof createManager>|null} */ (null),
  );

  useEffect(() => {
    let live = true;
    const current = () =>
      live &&
      api.order.value?.id === orderId &&
      api.authenticationState.value === auth;
    const next = createManager({
      client: createClient({
        appUrl: APP_URL,
        fetch: (input, init) => fetch(input, init),
        getToken: async () => {
          if (!current()) return "";
          const token = await api.sessionToken.get();
          // A slow token must never authorize a previous screen's request.
          return current() ? token : "";
        },
      }),
      orderId,
      hint: () => hasPlanLine(api.lines.value),
      preAuthenticated: () =>
        api.authenticationState.value === "pre_authenticated",
      onChange: (s) => current() && setState(s),
    });
    manager.current = next;
    next.load();
    return () => {
      live = false;
      manager.current = null;
    };
  }, [api, orderId, auth]);

  if (!state || state.view === "hidden") return null;
  if (auth !== "fully_authenticated" && state.view !== "signin") return null;
  // Nothing is drawn while the first answer is on its way: most orders have
  // no preorder, and a section that appears and vanishes is worse than none.
  if (state.view === "loading") return null;

  const t = api.i18n.translate;
  const m = manager.current;
  const { view, status, busy } = state;
  const kind = refundKind(status);
  const refund =
    kind === "amount" && status?.refund
      ? api.i18n.formatCurrency(Number(status.refund.amount), {
          currency: status.refund.currencyCode,
        })
      : null;
  /** @param {string} day */
  const date = (day) =>
    api.i18n.formatDate(new Date(day + "T12:00:00Z"), {
      dateStyle: "long",
      timeZone: "UTC",
    });
  const again = (
    <s-button disabled={busy} loading={busy} onClick={() => m?.refresh()}>
      {t(view === "error" ? "retry" : "checkStatus")}
    </s-button>
  );
  const confirming = view === "confirm" || view === "working";

  return (
    <s-section heading={t("heading")}>
      <s-stack gap="base">
        {status && view !== "cancelled" && view !== "already_cancelled" && (
          <s-unordered-list>
            {status.lines.map((line, index) => (
              <s-list-item key={index}>
                <s-text type="strong">
                  {t("line", { title: line.title, quantity: line.quantity })}
                </s-text>{" "}
                <s-text>
                  {line.shipDate
                    ? t("shipDate", { date: date(line.shipDate) })
                    : t("shipDateUnknown")}
                </s-text>
              </s-list-item>
            ))}
          </s-unordered-list>
        )}

        {view === "ready" && (
          <>
            {state.reason === "try_again" && (
              <s-banner tone="warning">
                <s-paragraph>{t("reason.try_again")}</s-paragraph>
              </s-banner>
            )}
            <s-paragraph>{t("intro")}</s-paragraph>
            <s-button tone="critical" onClick={() => m?.ask()}>
              {t("cancel")}
            </s-button>
          </>
        )}

        {confirming && (
          <s-banner tone="warning" heading={t("confirm.heading")}>
            <s-stack gap="base">
              <s-paragraph>
                {refund
                  ? t("confirm.bodyRefund", { amount: refund })
                  : t(
                      kind === "nothing"
                        ? "confirm.bodyNothing"
                        : "confirm.body",
                    )}
              </s-paragraph>
              <s-stack direction="inline" gap="base">
                <s-button
                  variant="primary"
                  tone="critical"
                  disabled={busy}
                  loading={busy}
                  onClick={() => m?.confirm()}
                >
                  {t(busy ? "working" : "confirm.yes")}
                </s-button>
                <s-button
                  variant="secondary"
                  disabled={busy}
                  onClick={() => m?.back()}
                >
                  {t("confirm.no")}
                </s-button>
              </s-stack>
            </s-stack>
          </s-banner>
        )}

        {view === "cancelled" && (
          <s-banner tone="success" heading={t("cancelled.heading")}>
            <s-paragraph>
              {refund
                ? t("cancelled.bodyRefund", { amount: refund })
                : t(
                    kind === "nothing"
                      ? "cancelled.bodyNothing"
                      : "cancelled.body",
                  )}
            </s-paragraph>
          </s-banner>
        )}

        {view === "already_cancelled" && (
          <s-banner tone="info" heading={t("alreadyCancelled.heading")}>
            <s-paragraph>{t("alreadyCancelled.body")}</s-paragraph>
          </s-banner>
        )}

        {view === "pending" && (
          <s-banner tone="info" heading={t("pending.heading")}>
            <s-stack gap="base">
              <s-paragraph>{t("pending.body")}</s-paragraph>
              {again}
            </s-stack>
          </s-banner>
        )}

        {view === "ineligible" && (
          <s-banner
            tone="info"
            heading={
              state.reason === "unavailable"
                ? undefined
                : t("ineligible.heading")
            }
          >
            <s-stack gap="base">
              <s-paragraph>{t(reasonKey(state.reason))}</s-paragraph>
              {state.reason === "unavailable" && again}
            </s-stack>
          </s-banner>
        )}

        {view === "failed" && (
          <s-banner tone="warning" heading={t("failed.heading")}>
            <s-stack gap="base">
              <s-paragraph>{t("failed.body")}</s-paragraph>
              <s-button
                disabled={busy}
                loading={busy}
                onClick={() => m?.refresh()}
              >
                {t("retry")}
              </s-button>
            </s-stack>
          </s-banner>
        )}

        {view === "unconfirmed" && (
          <s-banner tone="warning" heading={t("unconfirmed.heading")}>
            <s-stack gap="base">
              <s-paragraph>{t("unconfirmed.body")}</s-paragraph>
              {again}
            </s-stack>
          </s-banner>
        )}

        {view === "error" && (
          <s-banner tone="critical" heading={t("error.heading")}>
            <s-stack gap="base">
              <s-paragraph>{t("error.body")}</s-paragraph>
              {again}
            </s-stack>
          </s-banner>
        )}

        {view === "signin" && (
          <>
            <s-paragraph>{t("signin.body")}</s-paragraph>
            <s-button onClick={() => api.requireLogin().catch(() => {})}>
              {t("signin.action")}
            </s-button>
          </>
        )}

        {status?.manageUrl && !confirming && view !== "signin" && (
          <s-link href={status.manageUrl} target="_blank">
            {t("portal")}
          </s-link>
        )}
      </s-stack>
    </s-section>
  );
}
