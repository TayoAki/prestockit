// Optional signup fields for the restock alert form: first name, marketing
// consent and the confirmation-email notice (features/signup). stock.js
// requests this file the first time an alert form is shown and then calls
// PreStockItSignup(block) for each block. A block that gets options from the
// app receives block.signup, which stock.js reads when the buyer submits:
//   extras()  fields added to the request, sent to the app's signup route
//   clear()   empty the extra fields after a submission
//   check     the app's "check your inbox" text, or ""
// Without options (feature off, older app) nothing is set and stock.js keeps
// using the built-in signup.
if (!window.PreStockItSignup) {
  const json = "application/json";
  const asked = new WeakSet();
  // Once per page and proxy. null means the app has no options.
  const options = new Map();
  const text = (value) =>
    typeof value === "string" && value.trim() ? value : "";
  const load = async (proxy) => {
    const url = new URL(proxy + "/f/signup/config", location.origin);
    if (url.origin !== location.origin) throw Error();
    const r = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": json, Accept: json },
      body: JSON.stringify({ locale: document.documentElement.lang || "en" }),
      cache: "no-store",
      signal: AbortSignal.timeout(12000),
      redirect: "error",
    });
    if (!r.ok) throw Error();
    return r.json();
  };
  window.PreStockItSignup = (block) => {
    // The block setting only hides the two fields. The app's signup route
    // is used whenever the app offers one, so the buyer is told about a
    // confirmation email.
    if (block.dataset.signup === undefined || asked.has(block)) return;
    asked.add(block);
    const proxy = block.dataset.proxy;
    if (!options.has(proxy))
      options.set(
        proxy,
        load(proxy).catch(() => null),
      );
    options.get(proxy).then((found) => {
      if (!found || typeof found !== "object") return;
      const name = block.querySelector("[data-signup-name]"),
        consent = block.querySelector("[data-signup-consent]");
      // Text only. Nothing from the response becomes markup.
      if (name && found.name === true) {
        const label = text(found.text?.name);
        if (label) name.querySelector("span").textContent = label;
        name.hidden = false;
      }
      const terms = text(found.text?.consent);
      if (consent && found.consent === true && terms) {
        consent.querySelector("span").textContent = terms;
        consent.hidden = false;
      }
      block.signup = {
        check: text(found.text?.check),
        extras: () => ({
          name:
            (name &&
              !name.hidden &&
              name.querySelector("input").value.trim()) ||
            undefined,
          consent: Boolean(
            consent &&
            !consent.hidden &&
            consent.querySelector("input").checked,
          ),
          country: block.dataset.signup || undefined,
        }),
        clear() {
          if (name) name.querySelector("input").value = "";
          if (consent) consent.querySelector("input").checked = false;
        },
      };
    });
  };
  // Alert forms that were already showing while this file loaded.
  for (const block of document.querySelectorAll("stock-options"))
    if (block.state?.mail === true && block.state.signup === true)
      window.PreStockItSignup(block);
}
