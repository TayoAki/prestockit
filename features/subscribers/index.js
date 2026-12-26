// Subscriber records: the owner can sort and filter the waiting list by
// item, age and demand, and correct a waiting request (variant, quantity,
// language). This feature stores nothing of its own. It reads and edits the
// built-in alerts rows, so the built-in erasure and retention cover it.
import { z } from "zod";
import { waitlistEnabled } from "../../mail.js";

const day = 86400000;
const lifetime = 90 * day;
const variant = z.string().regex(/^[1-9]\d{0,23}$/);
// Same rule as the built-in "stop" action: nothing has been sent or started.
const untouched = `a.attempt=0 and a.delivery is null and a.email is not null and a.email<>''
 and not exists(select 1 from mail_jobs x where x.shop=a.shop and x.alert_code=a.code)`;
const waiting = "sent is null and attempt<7 and created>?";
const order = {
  newest: "a.created desc,a.rowid desc",
  oldest: "a.created asc,a.rowid asc",
  item: "i.title collate nocase asc,a.id asc,a.created asc,a.rowid asc",
  demand: "w.demand desc,w.waiting desc,a.id asc,a.created asc,a.rowid asc",
};

const listInput = z.strictObject({
  action: z.literal("subscribersList"),
  sort: z.enum(["newest", "oldest", "item", "demand"]).default("newest"),
  variant: variant.optional(),
  target: z.string().trim().min(1).max(80).optional(),
  title: z.string().trim().min(1).max(80).optional(),
  minAgeDays: z.int().min(0).max(90).optional(),
  maxAgeDays: z.int().min(0).max(90).optional(),
  minDemand: z.int().min(1).max(1000000).optional(),
  offset: z.int().min(0).max(100000).default(0),
});
const editInput = z
  .strictObject({
    action: z.literal("subscribersEdit"),
    sequence: z.int().positive(),
    proof: z.string().regex(/^[\w-]{43}$/),
    until: z.int().positive(),
    variant: variant.optional(),
    quantity: z.int().min(1).max(10).optional(),
    locale: z.enum(["en", "es", "fr"]).optional(),
  })
  .refine(
    (body) =>
      body.variant !== undefined ||
      body.quantity !== undefined ||
      body.locale !== undefined,
  );

// The grant covers one row generation, one staff member and five minutes.
// It never exposes the buyer's own code.
function grant(ctx, row, until) {
  return ctx.token.sign(grantParts(ctx, row, until));
}

export function demand(d, shop, now = Date.now()) {
  return d.all(
    `select a.id,i.title,count(*) waiting,sum(coalesce(q.units,1)) demand,min(a.created) oldest
     from alerts a join items i using(shop,id)
     left join alert_quantities q on q.code=a.code
     where a.shop=? and a.sent is null and a.attempt<7 and a.created>?
     group by a.id order by demand desc,waiting desc,a.id limit 200`,
    shop,
    now - lifetime,
  );
}

function list(ctx) {
  const input = listInput.parse(ctx.body);
  const now = Date.now();
  const where = [];
  const values = [];
  if (input.variant) {
    where.push("a.id=?");
    values.push(input.variant);
  }
  if (input.title) {
    where.push("i.title like ? escape '\\'");
    values.push("%" + input.title.replace(/[\\%_]/g, "\\$&") + "%");
  }
  if (input.minAgeDays !== undefined) {
    where.push("a.created<=?");
    values.push(now - input.minAgeDays * day);
  }
  if (input.maxAgeDays !== undefined) {
    where.push("a.created>=?");
    values.push(now - (input.maxAgeDays + 1) * day);
  }
  if (input.minDemand !== undefined) {
    where.push("w.demand>=?");
    values.push(input.minDemand);
  }
  ctx.v.audit(ctx.shop, "subscriber_records", ctx.subject);
  const rows = ctx.d.all(
    `select a.rowid sequence,a.id,i.title,a.email,a.recipient,a.created,a.code,
      coalesce(q.units,1) units,l.locale,w.waiting,w.demand,(${untouched}) editable
     from alerts a join items i using(shop,id)
     left join alert_quantities q on q.code=a.code
     left join mail_languages l on l.shop=a.shop and l.code=a.code
     join (select a2.id,count(*) waiting,sum(coalesce(q2.units,1)) demand
       from alerts a2 left join alert_quantities q2 on q2.code=a2.code
       where a2.shop=? and a2.${waiting.replaceAll(" and ", " and a2.")} group by a2.id) w on w.id=a.id
     where a.shop=? and a.${waiting.replaceAll(" and ", " and a.")}
     ${where.length ? "and " + where.join(" and ") : ""}
     order by ${order[input.sort]} limit 26 offset ?`,
    ctx.shop,
    now - lifetime,
    ctx.shop,
    now - lifetime,
    ...values,
    input.offset,
  );
  const until = now + 300000;
  return {
    records: rows.slice(0, 25).map((row) => ({
      id: row.id,
      title: row.title,
      created: row.created,
      ageDays: Math.max(0, Math.floor((now - row.created) / day)),
      quantity: row.units,
      locale: row.locale ?? null,
      email: row.email ? ctx.v.open(ctx.shop, row.email) : null,
      waiting: row.waiting,
      demand: row.demand,
      edit: row.editable
        ? { sequence: row.sequence, until, proof: grant(ctx, row, until) }
        : undefined,
    })),
    next: rows.length > 25 ? input.offset + 25 : null,
    items: demand(ctx.d, ctx.shop, now),
    // A customer can also request a move to a variant with no waiters.
    // Keep this result small and allow exact ID lookup for large catalogs.
    targets: ctx.d.all(
      `select i.id,i.title from items i
       where i.shop=? and i.stock<=0 and coalesce(i.url,'')<>''
       and not exists(select 1 from alert_preferences p where p.shop=i.shop and p.id=i.id and p.enabled=0)
       and (i.id=? or i.title like ? escape '\\')
       order by (i.id=?) desc,i.title collate nocase,i.id limit 50`,
      ctx.shop,
      input.target ?? "",
      "%" + (input.target ?? "").replace(/[\\%_]/g, "\\$&") + "%",
      input.target ?? "",
    ),
  };
}

// Returns { ok: true } or { ok: false, reason } so that the panel can explain
// an ordinary refusal. Nothing is written unless every check passes.
function edit(ctx) {
  const input = editInput.parse(ctx.body);
  const { d, shop } = ctx;
  ctx.v.audit(shop, "subscriber_edit", ctx.subject);
  let result = { ok: false, reason: "changed" };
  d.atomic(() => {
    const now = Date.now();
    if (input.until <= now || input.until > now + 300000) return;
    const row = d.one(
      `select a.rowid sequence,a.id,a.recipient,a.code,a.created,coalesce(q.units,1) units,l.locale
       from alerts a
       left join alert_quantities q on q.code=a.code
       left join mail_languages l on l.shop=a.shop and l.code=a.code
       where a.shop=? and a.rowid=? and a.sent is null and a.created>? and ${untouched}`,
      shop,
      input.sequence,
      now - lifetime,
    );
    if (
      !row ||
      !ctx.token.verify(grantParts(ctx, row, input.until), input.proof)
    )
      return;
    if (input.variant !== undefined && input.variant !== row.id) {
      const target = d.one(
        "select stock,url from items where shop=? and id=?",
        shop,
        input.variant,
      );
      if (!target || !target.url)
        return void (result = { ok: false, reason: "variant_unknown" });
      // A request for an item that is on sale would be answered at once.
      if (!Number.isInteger(target.stock) || target.stock > 0)
        return void (result = { ok: false, reason: "not_sold_out" });
      if (!waitlistEnabled(d, shop, input.variant))
        return void (result = { ok: false, reason: "waitlist_off" });
      if (
        d.one(
          "select 1 from alerts where shop=? and id=? and recipient=?",
          shop,
          input.variant,
          row.recipient,
        )
      )
        return void (result = { ok: false, reason: "duplicate" });
      d.run(
        "update alerts set id=?,stock_ticket=null where shop=? and rowid=? and code=?",
        input.variant,
        shop,
        row.sequence,
        row.code,
      );
    }
    if (input.quantity !== undefined)
      d.run(
        `insert into alert_quantities(code,units) values(?,?)
         on conflict(code) do update set units=excluded.units`,
        row.code,
        input.quantity,
      );
    if (input.locale !== undefined)
      d.run(
        `insert into mail_languages(shop,code,locale) values(?,?,?)
         on conflict(shop,code) do update set locale=excluded.locale`,
        shop,
        row.code,
        input.locale,
      );
    result = { ok: true };
  });
  return result;
}
function grantParts(ctx, row, until) {
  return [
    "edit",
    ctx.shop,
    ctx.subject,
    row.sequence,
    row.id,
    row.recipient,
    row.code,
    row.created,
    row.units,
    row.locale,
    until,
  ];
}

export default {
  name: "subscribers",
  flag: "FEATURE_SUBSCRIBERS",
  actions: {
    // Buyer email addresses: verified store owner only, as for the built-in
    // alertRecords action. No product write access is needed to read.
    subscribersList: { owner: true, canEdit: false, handler: list },
    subscribersEdit: { owner: true, canEdit: false, handler: edit },
  },
  load(ctx) {
    const owner = Boolean(ctx.staff.owner);
    if (!owner) return { owner };
    return {
      owner,
      waiting: ctx.d.one(
        `select count(*) n from alerts where shop=? and ${waiting}`,
        ctx.shop,
        Date.now() - lifetime,
      ).n,
    };
  },
  panel: "panel.html",
};
