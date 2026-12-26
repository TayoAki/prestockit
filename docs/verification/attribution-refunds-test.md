# Test for the refund handler

Append to `features/attribution/attribution.test.mjs` after applying `attribution-refunds.patch`, and add `"attribution_refunds"` to the table list in the "no readable buyer or order identity" test.

```js
test("a refund takes the returned units out of the recovered revenue, once", async (t) => {
  const f = seeded(t);
  f.alert("101", "ann@example.test", { sent: Date.now() - day });
  f.alert("102", "ann@example.test", { sent: Date.now() - day });
  await f
    .hook(
      "orders/paid",
      order(5001, "ann@example.test", [
        [101, 3, "20.00"],
        [102, 1, "50.00"],
      ]),
    )
    .expect(200);
  const refund = {
    id: 9001,
    order_id: 5001,
    refund_line_items: [
      // As Shopify sends it: a number, and an unrelated line without a variant.
      { quantity: 1, subtotal: 20, line_item: { variant_id: 101 } },
      { quantity: 1, subtotal: 5.5, line_item: { variant_id: null } },
    ],
  };
  await f.hook("refunds/create", refund, { signed: false }).expect(401);
  await f.hook("refunds/create", refund).expect(200);
  // A redelivery, and a refund for an order that was never matched.
  await f.hook("refunds/create", refund).expect(200);
  await f
    .hook("refunds/create", { ...refund, id: 9002, order_id: 4000 })
    .expect(200);
  let totals = (await f.report()).totals;
  assert.deepEqual(totals, [
    { currency: "EUR", orders: 1, units: 3, amount: 90 },
  ]);
  // The rest of the line, without a subtotal: taken by units.
  await f
    .hook("refunds/create", {
      id: 9003,
      order_id: 5001,
      refund_line_items: [{ quantity: 1, line_item: { variant_id: 101 } }],
    })
    .expect(200);
  totals = (await f.report()).totals;
  assert.deepEqual(totals, [
    { currency: "EUR", orders: 1, units: 2, amount: 70 },
  ]);
  // A full refund of a line removes its match.
  await f
    .hook("refunds/create", {
      id: 9004,
      order_id: 5001,
      refund_line_items: [
        { quantity: 5, subtotal: "20.00", line_item: { variant_id: 101 } },
        { quantity: 1, subtotal: "50.00", line_item: { variant_id: 102 } },
      ],
    })
    .expect(200);
  assert.deepEqual((await f.report()).totals, []);
  // The refund memory holds keyed tags only and expires with the flag off.
  assert.doesNotMatch(
    JSON.stringify(f.d.all("select * from attribution_refunds")),
    /9001|5001|example/,
  );
  f.d.run("update attribution_refunds set created=?", Date.now() - 91 * day);
  f.env.FEATURE_ATTRIBUTION = "0";
  await f.work();
  assert.equal(f.d.one("select count(*) n from attribution_refunds").n, 0);
});
```
