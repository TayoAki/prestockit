# Verification: public API

What the automated tests cannot show, because it needs the deployed app, a real store or an owner decision. Run against staging with `FEATURE_PUBLIC_API=1`, on the QA store with the terms accepted. Most important first. API reference: [../api.md](../api.md).

Set up once:

1. PreStockIt admin as the store owner → **Developer API keys**. Create a key "verify-read" with **Read only** and a key "verify-write" with **Read and restock signup**. Copy both and the base URL shown above the list.
2. In a shell: `export U=<base URL>`, `export R=<read key>`, `export W=<write key>`.

## 1. Which address the app sees (owner decision)

The limit on failed authentications is per caller address. `server.js` takes that address from the hosting proxy by hop count: `TRUST_PROXY_HOPS` (0 to 3), and when it is unset, 1 on Railway and 0 everywhere else (`docs/flags.md`, section 2). With 0 every caller has the proxy's address. This step shows whether the deployment's number is right. It must pass before `FEATURE_PUBLIC_API=1` stays on: with a number that is too low, all callers share one address **and** that address is blocked outright after 30 failures, so one stranger could lock out every key.

1. From your machine run 31 failing requests, each with a new key identifier:

   ```sh
   for i in $(seq 31); do curl -s -o /dev/null -w "%{http_code}\n" -H "Authorization: Bearer psk_$(printf '%016d' $i).$(printf 'A%.0s' $(seq 43))" "$U"; done | sort | uniq -c
   ```

   Expected: 30 × `401`, 1 × `429`.

2. Within the same minute, from a **different network** (a phone hotspot), run one failing request. Expected with the right number: `401` (your first machine's address is blocked, not this one). If it answers `429`, the app still sees a shared proxy address: the number is too low. Set `TRUST_PROXY_HOPS` one higher and repeat, or set it to `0` until the right number is known (then only further failures are refused and valid keys keep working).
3. Within the same minute run `curl -s -o /dev/null -w "%{http_code}\n" -H "Authorization: Bearer $R" "$U"` from the first machine and from the second network. Expected with the right number: `429` from the first machine (its address is over budget, valid key or not) and `200` from the second network.
4. Try to escape the limit: after a minute repeat step 1 adding `-H "X-Forwarded-For: 198.51.100.$i"`. Expected: the same counts as step 1. If every request answers `401`, the app believes an address the client wrote: the number is too high, or the proxy passes the client's header through without appending to it. Lower `TRUST_PROXY_HOPS` and report it at once.

With `TRUST_PROXY_HOPS=0` (or unset outside Railway) the expected answers are the earlier ones: step 2 `429`, step 3 `200` from both, step 4 unchanged counts.

## 2. Keys in the embedded admin

1. The key is shown once: reload the admin. Expected: both keys are listed with label, access and creation time, and no secret anywhere on the page.
2. Open the admin as a staff member who is not the store owner. Expected: no key list and no create button.
3. `curl -s -H "Authorization: Bearer $R" "$U"`. Expected: `{"api":"prestockit","version":"v1","shop":"<the QA store>","scope":"read","serverNow":…}`.
4. Reload the admin. Expected: "verify-read" shows a last-used time within this hour.
5. Revoke "verify-read". Immediately repeat step 3. Expected: `401 {"error":"unauthorized"}`. The key stays in the list as revoked.
6. Switch the browser language to French and to Spanish and reload the admin. Expected: the panel's texts are in that language. (The panel reads the browser language, not the Shopify admin language. If the embedded admin shows English regardless, note it.)

## 3. Reads match the storefront

With a product that has a live preorder (variant A) and a sold-out variant with the waitlist on (variant B):

1. `curl -s -H "Authorization: Bearer $W" "$U/variants?ids=<A>,<B>"`. Expected: A has `"mode":"preorder"` with the same ship date the Preorder block shows on the storefront, B has `"mode":"alert"` and `"waitlist":{"enabled":true,"open":true,…}`.
2. `curl -s -H "Authorization: Bearer $W" "$U/offers"`. Expected: A is listed.
3. `curl -s -i -H "Authorization: Bearer $W" "$U/products/<product of A>"`. Expected: `200`, headers `Cache-Control: no-store`, no `Access-Control-…` header.

## 4. A signup end to end

Outside production only the configured QA inbox can be enrolled.

1. ```sh
   curl -s -i -X POST -H "Authorization: Bearer $W" -H "Content-Type: application/json" \
     -d '{"variantId":"<B>","email":"<QA inbox>","locale":"en","confirmed":true}' "$U/restock-signups"
   ```
   Expected: `202`, `{"accepted":true,"receipt":"<43 characters>"}`. If the store has the signup options feature with confirmation on, the body also has `"confirm":true` and a confirmation email arrives at the QA inbox within a minute: open its link before step 3.
2. Run the same command again. Expected: the same status and the same headers apart from `Date`, `ETag` and the `RateLimit` counter, a body of the same length, and a different receipt.
3. `curl -s -H "Authorization: Bearer $W" "$U/waitlist"`. Expected: variant B with `"count":1`, and no address anywhere in the answer.
4. PreStockIt admin → the waitlist view. Expected: one request for B.
5. Restock B in Shopify. Expected: one alert email at the QA inbox, in English, with a withdrawal link.
6. Sign up again (step 1), then withdraw with the receipt:
   ```sh
   curl -s -X POST -H "Authorization: Bearer $W" -H "Content-Type: application/json" -d '{"receipt":"<receipt>"}' "$U/restock-signups/withdraw"
   ```
   Expected: `202 {"accepted":true}` and `count` back to 0 in step 3's request. Run it again: the same answer.
7. With another address: `-d '{"variantId":"<B>","email":"someone@example.com","confirmed":true}'`. Expected on staging: `403 {"error":"qa_inbox_only"}`.

## 5. Nothing secret in the logs

After steps 1 to 4, search the app's log output of the last hour (hosting dashboard → logs) for: `psk_`, the secret part of `$W` (the 43 characters after the dot), the QA inbox address, and the receipt from step 4. Expected: no match for any of them. If the hosting platform's own request log shows URLs, confirm it shows no `Authorization` header.

## 6. Request too large

```sh
curl -s -o /dev/null -w "%{http_code}\n" -X POST -H "Authorization: Bearer $W" -H "Content-Type: application/json" \
  -d "{\"variantId\":\"1\",\"email\":\"a@example.com\",\"confirmed\":true,\"x\":\"$(head -c 5000 /dev/zero | tr '\0' 'x')\"}" "$U/restock-signups"
```

Expected today: `502` with an empty body (the app's shared error handler answers every parser error other than 400 that way). The change asked of the integrator is to answer `413` for a body over the limit. After that change: `413`.

## 7. Uninstall

1. Create a key, confirm it works (step 2.3), uninstall the app from the store.
2. Repeat the request. Expected: `401`.
3. Reinstall. Expected: the key list is empty.

## Known limits, by design

- No webhooks or push: clients poll `GET /v1/offers`.
- The theme block's optional `requestedUnits` is not accepted.
- Product IDs in a path are decimal only.
- Rate-limit counters are kept in the memory of one app process. With more than one process each has its own counters, and a restart clears them.
