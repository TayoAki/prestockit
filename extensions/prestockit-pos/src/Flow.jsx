/** @jsxImportSource preact */
import "@shopify/ui-extensions/preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { backend } from "./config.js";
import { call, failure, newKey, validEmail } from "./client.js";

// One variant, two things staff can do for the customer in front of them:
//   a live preorder   -> email the customer the link to preorder online
//                        (Shopify POS cannot charge a preorder purchase
//                        option, see docs/channels.md), or read out the link
//   sold out          -> register the customer for a restock alert
/** @param {{api: any, variant: number}} props */
export function Flow({ api, variant }) {
  const t = api.i18n.translate;
  const [offer, setOffer] = useState(null),
    [email, setEmail] = useState(""),
    [consent, setConsent] = useState(false),
    [busy, setBusy] = useState(false),
    [done, setDone] = useState(""),
    [error, setError] = useState("");
  // One key per customer and variant, kept across retries of the same
  // request so that a second tap can never send a second email.
  const key = useRef({ value: "", for: "" });
  const sending = useRef(false);
  const locale = api.locale?.current?.value;

  useEffect(() => {
    let current = true;
    setOffer(null);
    setEmail("");
    setConsent(false);
    setDone("");
    setError("");
    call(api, backend, "offer", { variant: String(variant) }).then((result) => {
      if (!current) return;
      if (result.ok) setOffer(result.data);
      else {
        setOffer({ state: "error" });
        setError(t(failure(result)));
      }
    });
    return () => {
      current = false;
    };
  }, [variant]);

  async function submit(path) {
    if (busy || sending.current) return;
    const address = email.trim();
    if (!validEmail(address)) return setError(t("error.email"));
    if (!consent) return setError(t("error.consent"));
    sending.current = true;
    setBusy(true);
    setError("");
    const scope = path + "|" + variant + "|" + address.toLowerCase();
    if (key.current.for !== scope)
      key.current = { value: newKey(), for: scope };
    const result = await call(api, backend, path, {
      variant: String(variant),
      email: address,
      consent: true,
      ...(locale ? { locale } : {}),
      ...(path === "handoff" ? { key: key.current.value } : {}),
    });
    sending.current = false;
    setBusy(false);
    if (!result.ok || result.data?.state === "failed")
      return setError(t(failure(result)));
    // The address leaves the screen as soon as it has been handed over.
    setEmail("");
    setConsent(false);
    const message = t(
      path === "alert"
        ? result.data?.confirm === true
          ? "alert.confirm"
          : "alert.done"
        : result.data?.state === "pending"
          ? "preorder.queued"
          : "preorder.done",
    );
    setDone(message);
    api.toast?.show(message);
  }

  if (!offer) return <s-text>{t("loading")}</s-text>;
  const form = (path, action, consentLabel) => (
    <s-stack gap="base">
      <s-email-field
        label={t("email")}
        value={email}
        maxLength={254}
        required
        disabled={busy}
        onInput={(event) => {
          setEmail(event.currentTarget.value ?? "");
          setConsent(false);
          setDone("");
          setError("");
        }}
      />
      <s-switch
        label={consentLabel}
        disabled={busy}
        checked={consent}
        onChange={(event) => setConsent(Boolean(event.currentTarget.checked))}
      />
      <s-button
        variant="primary"
        disabled={busy}
        loading={busy}
        onClick={() => submit(path)}
      >
        {action}
      </s-button>
    </s-stack>
  );
  return (
    <s-stack gap="base">
      {offer.title ? <s-heading>{offer.title}</s-heading> : null}
      {error ? (
        <s-banner tone="critical" heading={error} />
      ) : done ? (
        <s-banner tone="success" heading={done} />
      ) : null}
      {offer.state === "preorder" ? (
        <s-stack gap="base">
          <s-text>{t("preorder.ships", { date: offer.eta })}</s-text>
          <s-banner tone="info" heading={t("preorder.why")} />
          {offer.mail
            ? form("handoff", t("preorder.send"), t("preorder.consent"))
            : null}
          <s-text>{t("preorder.scan")}</s-text>
          <s-text type="strong">{offer.url}</s-text>
        </s-stack>
      ) : offer.state === "waitlist" ? (
        <s-stack gap="base">
          <s-text>{t("alert.intro")}</s-text>
          {form("alert", t("alert.send"), t("alert.consent"))}
        </s-stack>
      ) : offer.state === "none" ? (
        <s-text>{t(offer.mail ? "none" : "noneMail")}</s-text>
      ) : null}
    </s-stack>
  );
}
