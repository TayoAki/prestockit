// Wholesale preorders across features: a draft order made for a company
// location is tracked as a preorder, counts against the quantity cap, gets
// the confirmation with a working cancel link once the buyer completed it,
// and is cancelled by the existing cancellation engine.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import request from "supertest";
import { sold } from "../quantity-caps/engine.js";
import { settled } from "../quantity-caps/index.js";
import { order, shop, wired } from "../_wiring/fixture.mjs";
import { wholesaleLines, wholesaleUnits } from "./units.js";
import { eligibility } from "./wholesale.js";

const location = "gid://shopify/CompanyLocation/5";
const contact = (n, customer) => ({
  id: "gid://shopify/CompanyContact/" + n,
  customer: { id: "gid://shopify/Customer/" + customer },
});
const place = () => ({
  id: location,
  name: "Lyon",
  company: {
    id: "gid://shopify/Company/3",
    name: "Atelier Nord",
    mainContact: contact(4, 7),
  },
  roleAssignments: { nodes: [{ companyContact: contact(4, 7) }] },
  catalogs: {
    pageInfo: { hasNextPage: false },
    nodes: [
      {
        id: "gid://shopify/CompanyLocationCatalog/1",
        status: "ACTIVE",
        publication: { id: "gid://shopify/Publication/9" },
      },
    ],
  },
});
const product = (published = ["gid://shopify/Publication/9"]) => ({
  id: "gid://shopify/Product/9",
  resourcePublicationsV2: {
    pageInfo: { hasNextPage: false },
    nodes: published.map((id) => ({ isPublished: true, publication: { id } })),
  },
});

// One built app with channels, cancellation and quantity caps on, variant
// 10 live with a cap, and a fake Shopify that keeps draft orders.
function setup(t, { cap = 5, names } = {}) {
  const book = { drafts: [], place: place(), product: product(), writes: [] };
  const f = wired(
    t,
    names ?? ["channels", "cancellation", "quantity-caps"],
    [],
    {
      shopify: {
        ChannelsInspect: () => ({ productVariant: null }),
        ChannelsLocation: () => ({
          companyLocation: book.place,
          productVariant: { product: book.product },
        }),
        ChannelsDraft: ({ input }) => {
          book.writes.push(input);
          const draft = {
            id: "gid://shopify/DraftOrder/" + (book.drafts.length + 1),
            name: "#D" + (book.drafts.length + 1),
            tags: input.tags,
            status: "OPEN",
            email: "merchant@example.test",
            order: null,
            lineItems: {
              nodes: input.lineItems.map((line) => ({
                quantity: line.quantity,
                variant: { id: line.variantId },
              })),
            },
          };
          book.drafts.push(draft);
          return { draftOrderCreate: { draftOrder: draft, userErrors: [] } };
        },
        ChannelsDraftRead: ({ id }) => ({
          draftOrder: book.drafts.find((draft) => draft.id === id) ?? null,
        }),
        ChannelsDraftFind: () => ({ draftOrders: { nodes: [] } }),
        ChannelsWholesaleDraft: ({ id }) => ({
          draftOrder: book.drafts.find((draft) => draft.id === id) ?? null,
        }),
        ChannelsWholesaleDraftMail: ({ id }) => ({
          shop: { name: "Demo Store" },
          draftOrder: book.drafts.find((draft) => draft.id === id) ?? null,
        }),
        ChannelsWholesaleOrder: ({ id }) => {
          const o = f.fake.store.get(id.split("/").pop());
          return {
            order: o && {
              id,
              name: o.name,
              test: o.test,
              cancelledAt: o.cancelledAt,
              customer: { id: o.customer },
              lineItems: {
                nodes: o.lines.map((line) => ({
                  id: line.id,
                  currentQuantity: line.currentQuantity,
                  unfulfilledQuantity: line.unfulfilledQuantity,
                  variant: line.variant
                    ? { id: "gid://shopify/ProductVariant/" + line.variant }
                    : null,
                })),
              },
            },
          };
        },
        ChannelsWholesaleOrderMail: ({ id }) => {
          const o = f.fake.store.get(id.split("/").pop());
          return {
            shop: { name: "Demo Store" },
            order: o && {
              id,
              name: o.name,
              email: f.state.email,
              test: o.test,
              cancelledAt: o.cancelledAt,
              customerLocale: f.state.locale,
              totalReceivedSet: {
                presentmentMoney: { amount: "120.00", currencyCode: "EUR" },
              },
              totalOutstandingSet: {
                presentmentMoney: { amount: "0.00", currencyCode: "EUR" },
              },
            },
          };
        },
      },
    },
  );
  t.after(settled);
  const now = Date.now();
  f.d.run(
    `insert into items(shop,id,title,url,stock,policy,plan,groupid,eta,planonly,variant_count,has_group,product_gid)
     values(?,'10','Lamp · Brass',?,0,'CONTINUE','501','gid://shopify/SellingPlanGroup/54','2027-03-01',1,1,1,'gid://shopify/Product/9')`,
    shop,
    "https://" + shop + "/products/lamp",
  );
  if (cap)
    f.d.run(
      `INSERT INTO quantity_caps_rules(shop,id,cap,per_order,hold_back,source,started,updated)
       VALUES(?,'10',?,NULL,0,'backorder',?,?)`,
      shop,
      cap,
      now - 3600000,
      now,
    );
  f.d.run(
    "INSERT INTO channels_b2b(shop,id,mode,updated) VALUES(?,'10','draft',?)",
    shop,
    now,
  );
  const draft = (quantity, key = randomUUID()) =>
    f.admin({
      action: "channelsDraftCreate",
      key,
      id: "10",
      quantity,
      location,
      locale: "en",
    });
  const rule = () =>
    f.d.one("SELECT * FROM quantity_caps_rules WHERE shop=? AND id='10'", shop);
  const row = () =>
    f.d.one("SELECT * FROM channels_wholesale WHERE shop=?", shop);
  // The buyer pays the invoice: Shopify completes the draft into an order
  // that keeps the draft's tags and has no selling plan.
  const complete = async (id, quantity) => {
    const o = order(id, [
      { n: id * 10 + 1, title: "Lamp · Brass", price: "40.00", quantity },
    ]);
    o.lines[0].variant = "10";
    f.fake.store.set(String(id), o);
    book.drafts[0].status = "COMPLETED";
    book.drafts[0].order = { id: "gid://shopify/Order/" + id };
    await f
      .hook("orders/create", {
        id,
        tags: book.drafts[0].tags.join(", "),
        line_items: [{ variant_id: 10, quantity }],
      })
      .expect(200);
  };
  return { f, book, draft, rule, row, complete };
}
const linkIn = (text) =>
  /https:\/\/test\.invalid\/f\/cancellation\/m\/[A-Za-z0-9_.-]+/.exec(
    text,
  )?.[0];

test("a wholesale preorder is tracked from the draft to the buyer's own cancellation", async (t) => {
  const { f, book, draft, rule, row, complete } = setup(t);
  const created = (await draft(3).expect(200)).body;
  assert.equal(created.ok, true);
  assert.equal(book.writes.length, 1);
  // The draft is made for a contact with a role at that location.
  assert.deepEqual(book.writes[0].purchasingEntity.purchasingCompany, {
    companyId: "gid://shopify/Company/3",
    companyContactId: "gid://shopify/CompanyContact/4",
    companyLocationId: location,
  });
  // Tracked as a preorder. The company is sealed, never plain text.
  let tracked = row();
  assert.equal(tracked.state, "draft");
  assert.equal(tracked.quantity, 3);
  assert.equal(tracked.eta, "2027-03-01");
  assert.doesNotMatch(JSON.stringify(tracked), /Atelier|Lyon|Customer\/7/);
  assert.deepEqual(f.v.open(shop, tracked.buyer), {
    company: "Atelier Nord",
    location: "Lyon",
  });
  // Its units come out of the cap of 5, so a second draft for 3 is refused
  // before anything is sent, and one for 2 fits.
  assert.equal(sold(f.d, shop, rule()), 3);
  assert.deepEqual((await draft(3).expect(200)).body, {
    ok: false,
    reason: "cap",
    left: 2,
  });
  assert.equal(book.writes.length, 1);
  assert.equal(f.d.one("SELECT count(*) n FROM channels_drafts").n, 1);

  // The report: marked wholesale, with the company, for staff with order
  // access.
  let view = (await f.admin({ action: "load" }).expect(200)).body.features
    .channels.wholesale;
  assert.equal(view.canView, true);
  assert.deepEqual(view.totals, {
    drafts: 1,
    draftUnits: 3,
    orders: 0,
    units: 0,
    tests: 0,
  });
  assert.equal(view.rows.length, 1);
  assert.equal(view.rows[0].channel, "wholesale");
  assert.equal(view.rows[0].company, "Atelier Nord · Lyon");
  assert.equal(view.rows[0].state, "draft");
  assert.equal(view.rows[0].name, "#D1");

  // Nothing is mailed for an open draft, and its lines are not an order's.
  await f.work();
  assert.equal(f.mail.length, 0);
  assert.equal(wholesaleLines(f.d, shop, "7001").size, 0);

  // The buyer completes the draft. The worker follows it into the order
  // and sends the preorder confirmation with the cancel link.
  await complete(7001, 3);
  await f.work();
  tracked = row();
  assert.equal(tracked.state, "ordered");
  assert.equal(tracked.order_id, "7001");
  assert.deepEqual(JSON.parse(tracked.lines), ["gid://shopify/LineItem/70011"]);
  assert.equal(f.mail.length, 1);
  const [message] = f.mail;
  assert.match(message.subject, /preorder is confirmed/);
  assert.match(message.text, /3 × Lamp · Brass/);
  assert.match(message.text, /Manage or cancel your preorder/);
  const url = linkIn(message.text);
  assert.ok(url);
  // Sent once, however often the worker runs.
  await f.work();
  await f.work();
  assert.equal(f.mail.length, 1);
  assert.equal(sold(f.d, shop, rule()), 3);

  // The portal knows the line although it has no selling plan, shows the
  // ship date the buyer was promised, and cancels through the engine.
  const path = new URL(url).pathname;
  const page = await request(f.app).get(path).expect(200);
  assert.match(page.text, /Lamp · Brass/);
  assert.doesNotMatch(page.text, /no preorder items/);
  assert.equal(f.count("CancellationCancel"), 0);
  await request(f.app).post(path).expect(303);
  assert.equal(f.count("CancellationCancel"), 1);
  assert.ok(f.fake.store.get("7001").cancelledAt);
  // The event released the units at once; the read confirms.
  assert.equal(row().state, "cancelled");
  assert.equal(sold(f.d, shop, rule()), 0);
  await f.hook("orders/cancelled", { id: 7001, line_items: [] }).expect(200);
  await f.work();
  assert.equal(row().state, "cancelled");
  view = (await f.admin({ action: "load" }).expect(200)).body.features.channels
    .wholesale;
  assert.equal(view.rows[0].state, "cancelled");
  assert.equal(view.totals.orders, 0);
  assert.equal(f.count("CancellationCancel"), 1);
});

test("only the recorded wholesale lines count as preorder lines", async (t) => {
  const { f, draft, complete } = setup(t, { cap: 0 });
  await draft(2).expect(200);
  // The merchant added an ordinary item to the draft before sending it.
  const o = order(7002, [
    { n: 70021, title: "Lamp · Brass", price: "40.00", quantity: 2 },
    { n: 70022, title: "Shade", price: "10.00", quantity: 1 },
  ]);
  o.lines[0].variant = "10";
  o.lines[1].variant = "11";
  await complete(7002, 2);
  f.fake.store.set("7002", o);
  await f.work();
  assert.deepEqual(
    [...wholesaleLines(f.d, shop, "gid://shopify/Order/7002")],
    [["gid://shopify/LineItem/70021", "2027-03-01"]],
  );
  // An order the app never tracked has no preorder line, plan or not.
  const other = order(7003, [
    { n: 70031, title: "Lamp · Brass", price: "40.00", quantity: 1 },
  ]);
  other.lines[0].variant = "10";
  f.fake.store.set("7003", other);
  assert.equal(wholesaleLines(f.d, shop, "7003").size, 0);
  const { manageLink } = await import("../cancellation/link.js");
  const untracked = new URL(manageLink({ d: f.d, env: f.env }, shop, "7003"))
    .pathname;
  assert.match((await request(f.app).get(untracked)).text, /no preorder items/);
  // Cancelling the wholesale line of the mixed order removes that line
  // only, through an order edit.
  const path = new URL(manageLink({ d: f.d, env: f.env }, shop, "7002"))
    .pathname;
  await request(f.app).post(path).expect(303);
  assert.equal(f.count("CancellationCancel"), 0);
  assert.equal(f.count("CancellationEditCommit"), 1);
  assert.equal(f.fake.store.get("7002").lines[0].currentQuantity, 0);
  assert.equal(f.fake.store.get("7002").lines[1].currentQuantity, 1);
  await f.work();
  assert.equal(
    f.d.one("SELECT state FROM channels_wholesale").state,
    "cancelled",
  );
});

test("the answers for other features are safe without the table and exact with it", async (t) => {
  const broken = {
    one: () => {
      throw Error("no such table");
    },
    all: () => {
      throw Error("no such table");
    },
  };
  assert.equal(wholesaleUnits(broken, shop, "10", 0), 0);
  assert.equal(wholesaleLines(broken, shop, "1").size, 0);
  const { f, draft, rule } = setup(t);
  assert.equal(wholesaleUnits(f.d, shop, "10", 0), 0);
  await draft(2).expect(200);
  assert.equal(wholesaleUnits(f.d, shop, "10", 0), 2);
  // Only units since the rule started count, like every other order.
  assert.equal(wholesaleUnits(f.d, shop, "10", Date.now() + 1000), 0);
  assert.equal(wholesaleUnits(f.d, shop, "11", 0), 0);
  // An unconfirmed draft counts too: it may exist.
  f.d.run("UPDATE channels_wholesale SET state='pending'");
  assert.equal(sold(f.d, shop, rule()), 2);
  for (const state of ["cancelled", "deleted"]) {
    f.d.run("UPDATE channels_wholesale SET state=?", state);
    assert.equal(sold(f.d, shop, rule()), 0);
  }
  // With the caps feature off no cap is applied to a draft.
  const off = setup(t, { names: ["channels"], cap: 0 });
  assert.equal((await off.draft(50).expect(200)).body.ok, true);
});

test("eligibility: a contact at the location and a catalog that sells the product", () => {
  const ok = eligibility(place(), product());
  assert.deepEqual(ok, {
    contact: "gid://shopify/CompanyContact/4",
    customer: "gid://shopify/Customer/7",
  });
  // The main contact has no role here: a contact of this location is used.
  const other = place();
  other.roleAssignments.nodes = [{ companyContact: contact(8, 9) }];
  assert.equal(
    eligibility(other, product()).contact,
    "gid://shopify/CompanyContact/8",
  );
  // No role assignments readable: the main contact, as before.
  const bare = place();
  delete bare.roleAssignments;
  assert.equal(
    eligibility(bare, product()).contact,
    "gid://shopify/CompanyContact/4",
  );
  bare.company.mainContact = null;
  assert.deepEqual(eligibility(bare, product()), { reason: "contact" });
  assert.deepEqual(eligibility(null, product()), { reason: "company" });
  // The product is not published to the location's catalog.
  assert.deepEqual(eligibility(place(), product([])), { reason: "catalog" });
  assert.deepEqual(
    eligibility(place(), product(["gid://shopify/Publication/1"])),
    { reason: "catalog" },
  );
  // A catalog without a publication sells what the channel sells.
  const open = place();
  open.catalogs.nodes[0].publication = null;
  assert.ok(eligibility(open, product([])).contact);
  // Only an active catalog counts, and no catalog is not a yes.
  const draftCatalog = place();
  draftCatalog.catalogs.nodes[0].status = "DRAFT";
  assert.deepEqual(eligibility(draftCatalog, product()), { reason: "catalog" });
  const none = place();
  none.catalogs.nodes = [];
  assert.deepEqual(eligibility(none, product()), { reason: "catalog" });
  // More catalogs than were read, or an unreadable answer, is unknown.
  none.catalogs.pageInfo.hasNextPage = true;
  assert.deepEqual(eligibility(none, product()), { reason: "eligibility" });
  const unread = place();
  delete unread.catalogs;
  assert.deepEqual(eligibility(unread, product()), { reason: "eligibility" });
  assert.deepEqual(eligibility(place(), null), { reason: "eligibility" });
});

test("a company location that may not buy the product gets no draft", async (t) => {
  const { f, book, draft } = setup(t);
  book.product = product([]);
  assert.deepEqual((await draft(1).expect(200)).body, {
    ok: false,
    reason: "catalog",
  });
  assert.equal(book.writes.length, 0);
  assert.equal(f.d.one("SELECT count(*) n FROM channels_wholesale").n, 0);
  assert.equal(f.d.one("SELECT count(*) n FROM channels_drafts").n, 0);
});
