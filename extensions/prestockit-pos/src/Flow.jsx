/** @jsxImportSource preact */
import "@shopify/ui-extensions/preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { backend } from "./config.js";
import {
  attribution,
  call,
  failure,
  newKey,
  quantityOf,
  validEmail,
} from "./client.js";

// One variant, two things staff can do for the customer in front of them:
//   a live preorder   -> staff choose the quantity and hand the customer a
//                        link to preorder online, by email or as a QR
//                        code (Shopify POS cannot charge a preorder
//                        purchase option, see docs/channels.md). The link
//                        carries the variant and quantity, and the online
//                        order is attributed to this location and staff
//   sold out          -> register the customer for a restock alert
/** @param {{api: any, variant: number}} props */
export function Flow({ api, variant }) {
  const t = api.i18n.translate;
  const [offer, setOffer] = useState(null),
    [email, setEmail] = useState(""),
    [consent, setConsent] = useState(false),
    [quantity, setQuantity] = useState("1"),
    // { url, qr } of the hand-off link shown on screen, for this quantity.
    [link, setLink] = useState(null),
    [busy, setBusy] = useState(false),
    [done, setDone] = useState(""),
    [error, setError] = useState("");
  // One key per customer and variant, kept across retries of the same
  // request so that a second tap can never send a second email.
  const key = useRef({ value: "", for: "" });
  const sending = useRef(false);
  const linkKey = useRef({ value: "", for: "" });
  const generation = useRef(0);
  const locale = api.locale?.current?.value;

  useEffect(() => {
    let current = true;
    generation.current++;
    setOffer(null);
    setEmail("");
    setConsent(false);
    setLink(null);
    setQuantity("1");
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
    const count = quantityOf(quantity);
    if (path === "handoff" && !count) return setError(t("error.quantity"));
    const revision = generation.current;
    sending.current = true;
    setBusy(true);
    setError("");
    const scope =
      path + "|" + variant + "|" + count + "|" + address.toLowerCase();
    if (key.current.for !== scope)
      key.current = { value: newKey(), for: scope };
    const result = await call(api, backend, path, {
      variant: String(variant),
      email: address,
      consent: true,
      ...(locale ? { locale } : {}),
      ...(path === "handoff"
        ? { key: key.current.value, quantity: count, ...attribution(api) }
        : {}),
    });
    sending.current = false;
    setBusy(false);
    if (revision !== generation.current) return;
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

  // The link, and its QR code, for the customer's own phone. No address is
  // asked for and nothing about the customer is sent.
  async function show() {
    if (busy || sending.current) return;
    const count = quantityOf(quantity);
    if (!count) return setError(t("error.quantity"));
    const revision = generation.current;
    sending.current = true;
    setBusy(true);
    setError("");
    const scope = variant + "|" + count;
    if (linkKey.current.for !== scope)
      linkKey.current = { value: newKey(), for: scope };
    const result = await call(api, backend, "link", {
      key: linkKey.current.value,
      variant: String(variant),
      quantity: count,
      ...(locale ? { locale } : {}),
      ...attribution(api),
    });
    sending.current = false;
    setBusy(false);
    if (revision !== generation.current) return;
    if (!result.ok || !result.data?.url) return setError(t(failure(result)));
    setLink({ url: result.data.url, qr: result.data.qr });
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
          <s-number-field
            label={t("preorder.quantity")}
            value={quantity}
            disabled={busy}
            min={1}
            max={offer.max ?? 99}
            inputMode="numeric"
            onInput={(event) => {
              setQuantity(String(event.currentTarget.value ?? ""));
              // A link belongs to the quantity it was made for.
              setLink(null);
            }}
          />
          {offer.link ? (
            <s-button disabled={busy} onClick={show}>
              {t("preorder.qr")}
            </s-button>
          ) : null}
          {link ? (
            <s-stack gap="base">
              <s-text>{t("preorder.qrHelp")}</s-text>
              {link.qr ? <s-image src={link.qr} inlineSize="fill" /> : null}
              <s-text>{t("preorder.link")}</s-text>
              <s-text type="strong">{link.url}</s-text>
            </s-stack>
          ) : null}
          {offer.mail
            ? form("handoff", t("preorder.send"), t("preorder.consent"))
            : null}
          {offer.link ? null : (
            <s-stack gap="base">
              <s-text>{t("preorder.scan")}</s-text>
              <s-text type="strong">{offer.url}</s-text>
            </s-stack>
          )}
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
