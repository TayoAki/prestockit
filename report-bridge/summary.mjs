import { parse } from "csv-parse/sync";
import { z } from "zod";

const scope = ["Scope", "Placed from", "Placed through", "Shop time zone"];
const comparison = ["Previous from", "Previous through", "Previous requests"];
const watchComparison = [
  "Previous from",
  "Previous through",
  "Previous retained signups",
  "Change",
];
const headers = {
  watchboard: [
    "As of UTC",
    "Shop time zone",
    "Group",
    "Minimum open",
    "Minimum only",
    "Meets minimum",
    "Product ID",
    "Product handle",
    "Variant ID",
    "Variant",
    "SKU",
    "Options",
    "Open requests",
    "From",
    "Through",
    "Signup coverage",
    "Retained signups",
  ],
  analytics: [
    ...scope,
    "Currency",
    "Orders",
    "Fully paid orders",
    "Gross units",
    "Paid units due",
    "Units due",
    "Fulfilled units",
    "Cancelled orders",
    "Removed or refunded units",
    "Overdue orders",
  ],
  batches: [
    ...scope,
    "Planned release UTC",
    "Variant ID",
    "Product at checkout",
    "Orders in batch",
    "Paid scheduled units",
  ],
  waitlist: [
    "Report",
    "From",
    "Through",
    "Shop time zone",
    "History",
    "Product ID",
    "Product handle",
    "Variant ID",
    "Variant",
    "SKU",
    "Options",
    "Requests",
    "Waiting now",
    "Provider accepted",
    "Final failure",
  ],
};
const zones = new Set([
  ...Intl.supportedValuesOf("timeZone"),
  "UTC",
  "Etc/UTC",
]);
const currencies = new Set(Intl.supportedValuesOf("currency"));
const count = z.int().min(0).max(999999999);
const day = z.iso.date();
const common = {
  from: day,
  through: day,
  zone: z.string().refine((x) => zones.has(x)),
};
const mode = z.enum(["live", "test"]);
const group = z
  .strictObject({
    currency: z.string().refine((x) => currencies.has(x)),
    orders: count.positive(),
    fullyPaidOrders: count,
    grossUnits: count,
    paidUnitsDue: count,
    unitsDue: count,
    fulfilledUnits: count,
    cancelledOrders: count,
    removedOrRefundedUnits: count,
    overdueOrders: count,
  })
  .refine(
    (g) =>
      g.fullyPaidOrders + g.cancelledOrders <= g.orders &&
      g.overdueOrders <= g.orders &&
      g.paidUnitsDue <= g.unitsDue &&
      g.unitsDue <= g.grossUnits,
  );
const shape = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("watchboard"),
    ...common,
    asOfUTC: z.iso.datetime({ precision: 3 }),
    group: z.enum(["product", "variant"]),
    minimumOpen: z.int().min(1).max(999999),
    minimumOnly: z.boolean(),
    rows: z.int().min(1).max(2000),
    meetingMinimum: count,
    waiting: count.positive(),
    coverage: z.enum(["retained", "unavailable"]),
    retainedSignups: count.nullable(),
    previous: z
      .strictObject({
        from: day,
        through: day,
        retainedSignups: count,
        change: z.int().min(-999999999).max(999999999),
      })
      .optional(),
  }),
  z.strictObject({
    kind: z.literal("analytics"),
    ...common,
    mode,
    groups: z.array(group).min(1).max(200),
  }),
  z.strictObject({
    kind: z.literal("batches"),
    ...common,
    mode,
    releases: z
      .array(z.strictObject({ dayUTC: day, units: count.positive() }))
      .min(1)
      .max(500),
  }),
  z.strictObject({
    kind: z.literal("waitlist"),
    ...common,
    from: day.nullable(),
    requests: count,
    waiting: count,
    providerAccepted: count,
    finalFailures: count,
    previous: z
      .strictObject({ from: day, through: day, requests: count })
      .optional(),
  }),
]);
function requireValid(value) {
  if (!value) throw Error("Invalid report");
}
export function validateSummary(value) {
  const data = shape.parse(value);
  requireValid(!data.from || data.from <= data.through);
  if (data.kind === "watchboard") validateWatch(data);
  if (data.kind === "analytics")
    requireValid(
      new Set(data.groups.map((r) => r.currency)).size === data.groups.length,
    );
  if (data.kind === "batches")
    requireValid(
      new Set(data.releases.map((r) => r.dayUTC)).size === data.releases.length,
    );
  if (data.kind === "waitlist") {
    requireValid(
      data.requests ===
        data.waiting + data.providerAccepted + data.finalFailures,
    );
    if (!data.from)
      requireValid(data.waiting === data.requests && !data.previous);
    if (data.previous)
      requireValid(
        data.previous.from <= data.previous.through &&
          data.previous.through < data.from,
      );
  }
  return data;
}
function integer(raw) {
  requireValid(/^(0|[1-9]\d{0,8})$/.test(raw));
  return Number(raw);
}
function unique(seen, id) {
  requireValid(!seen.has(id));
  seen.add(id);
}
const equal = (a, b) =>
  a.length === b.length && a.every((value, i) => value === b[i]);

// Anchor both completed calendar weeks to the snapshot's shop date. Work
// with day labels after localizing so UTC offset changes cannot move a week.
function validateWatch(data) {
  const {
    asOfUTC,
    zone,
    minimumOpen,
    minimumOnly,
    rows,
    meetingMinimum,
    waiting,
    retainedSignups,
    previous,
  } = data;
  const when = new Date(asOfUTC);
  requireValid(when.toISOString() === asOfUTC);
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    })
      .formatToParts(when)
      .map(({ type, value }) => [type, value]),
  );
  const today = new Date(
    parts.year + "-" + parts.month + "-" + parts.day + "T00:00:00Z",
  );
  const sinceSunday = today.getUTCDay() || 7;
  const date = (offset) =>
    new Date(today.valueOf() - (sinceSunday + offset) * 86400000)
      .toISOString()
      .slice(0, 10);
  requireValid(data.from === date(6) && data.through === date(0));
  requireValid(
    meetingMinimum <= rows &&
      (!minimumOnly || meetingMinimum === rows) &&
      (minimumOpen > 1 || meetingMinimum === rows) &&
      waiting >= meetingMinimum * minimumOpen + (rows - meetingMinimum) &&
      (meetingMinimum > 0 || waiting <= rows * (minimumOpen - 1)),
  );
  requireValid(
    (data.coverage === "unavailable") === (retainedSignups === null),
  );
  if (previous)
    requireValid(
      retainedSignups !== null &&
        previous.from === date(13) &&
        previous.through === date(7) &&
        previous.change === retainedSignups - previous.retainedSignups,
    );
}

function watchSummary(rows, compared) {
  const first = rows[0];
  const [asOfUTC, zone, group, minimum, only] = first;
  const [from, through, coverage] = first.slice(13, 16);
  requireValid(rows.length <= 2000 && ["Yes", "No"].includes(only));
  requireValid(["Retained only", "Unavailable"].includes(coverage));
  const available = coverage === "Retained only";
  requireValid(available || !compared);
  const minimumOpen = integer(minimum),
    minimumOnly = only === "Yes";
  const seen = new Set();
  const validID = (id) => /^[1-9]\d{0,23}$/.test(id);
  let waiting = 0,
    meetingMinimum = 0,
    signups = 0,
    before = 0;
  for (const [i, row] of rows.entries()) {
    requireValid(
      equal(row.slice(0, 5), first.slice(0, 5)) &&
        equal(row.slice(13, 16), first.slice(13, 16)),
    );
    const product = row[6],
      variant = row[8];
    requireValid(!product || validID(product));
    if (group === "product" && product) {
      requireValid(row.slice(8, 12).every((value) => value === ""));
      unique(seen, "product:" + product);
    } else {
      // A product without a catalog link appears as one fallback variant.
      // In variant mode every sibling has a distinct row.
      requireValid(validID(variant));
      unique(seen, "variant:" + variant);
    }
    const open = integer(row[12]);
    const meets = open >= minimumOpen;
    requireValid(
      open > 0 &&
        (!i || open <= Number(rows[i - 1][12])) &&
        row[5] === (meets ? "Yes" : "No") &&
        (!minimumOnly || meets),
    );
    waiting += open;
    if (meets) meetingMinimum++;
    if (!available) {
      requireValid(row[16] === "");
      continue;
    }
    const current = integer(row[16]);
    signups += current;
    if (compared) {
      requireValid(equal(row.slice(17, 19), first.slice(17, 19)));
      const previous = integer(row[19]);
      const change = current - previous;
      // Accept a spreadsheet-escaped minus only for the exact computed value.
      requireValid(
        row[20] === String(change) || (change < 0 && row[20] === "'" + change),
      );
      before += previous;
    }
  }
  return validateSummary({
    kind: "watchboard",
    asOfUTC,
    zone,
    group,
    minimumOpen,
    minimumOnly,
    rows: rows.length,
    meetingMinimum,
    waiting,
    from,
    through,
    coverage: available ? "retained" : "unavailable",
    retainedSignups: available ? signups : null,
    ...(compared
      ? {
          previous: {
            from: first[17],
            through: first[18],
            retainedSignups: before,
            change: signups - before,
          },
        }
      : {}),
  });
}

// Only explicit PreStockIt report columns can contribute to the output.
// Discard all free text, even when it looks like harmless product metadata.
export function summarize(kind, csv) {
  requireValid(
    Object.hasOwn(headers, kind) && Buffer.byteLength(csv) <= 2097152,
  );
  const [header, ...rows] = parse(csv, { bom: true, max_record_size: 32768 });
  requireValid(header && rows.length >= 1 && rows.length <= 5000);
  const compared =
    (kind === "waitlist" &&
      equal(header, [...headers.waitlist, ...comparison])) ||
    (kind === "watchboard" &&
      equal(header, [...headers.watchboard, ...watchComparison]));
  requireValid(compared || equal(header, headers[kind]));
  if (kind === "watchboard") return watchSummary(rows, compared);
  const prefix = rows[0].slice(0, 4);
  const [type, from, through, zone] = prefix;
  const base = { kind, from: from || null, through, zone };
  const seen = new Set(),
    groups = [],
    batches = new Map();
  const totals = {
    requests: 0,
    waiting: 0,
    providerAccepted: 0,
    finalFailures: 0,
  };
  if (compared)
    totals.previous = { from: rows[0][15], through: rows[0][16], requests: 0 };
  for (const row of rows) {
    requireValid(equal(prefix, row.slice(0, 4)));
    if (kind === "analytics") {
      const currency = row[4];
      unique(seen, currency);
      const [
        orders,
        fullyPaidOrders,
        grossUnits,
        paidUnitsDue,
        unitsDue,
        fulfilledUnits,
        cancelledOrders,
        removedOrRefundedUnits,
        overdueOrders,
      ] = row.slice(5).map(integer);
      groups.push({
        currency,
        orders,
        fullyPaidOrders,
        grossUnits,
        paidUnitsDue,
        unitsDue,
        fulfilledUnits,
        cancelledOrders,
        removedOrRefundedUnits,
        overdueOrders,
      });
    } else if (kind === "batches") {
      const release = row[4];
      requireValid(
        /^[1-9]\d{0,23}$/.test(row[5]) &&
          integer(row[7]) > 0 &&
          integer(row[8]) >= integer(row[7]),
      );
      unique(seen, release + "/" + row[5]);
      batches.set(release, (batches.get(release) || 0) + integer(row[8]));
    } else {
      requireValid(
        type === (from ? "Retained signups" : "Open requests") &&
          row[4] === "Partial · retained records only" &&
          /^[1-9]\d{0,23}$/.test(row[7]),
      );
      unique(seen, row[7]);
      const [requests, waiting, accepted, failed] = row
        .slice(11, 15)
        .map(integer);
      requireValid(requests === waiting + accepted + failed);
      totals.requests += requests;
      totals.waiting += waiting;
      totals.providerAccepted += accepted;
      totals.finalFailures += failed;
      if (compared) {
        requireValid(
          row[15] === totals.previous.from &&
            row[16] === totals.previous.through,
        );
        totals.previous.requests += integer(row[17]);
      }
    }
  }
  if (kind === "analytics")
    return validateSummary({ ...base, mode: type, groups });
  if (kind === "batches")
    return validateSummary({
      ...base,
      mode: type,
      releases: Array.from(batches, ([dayUTC, units]) => ({
        dayUTC,
        units,
      })).sort((a, b) => a.dayUTC.localeCompare(b.dayUTC)),
    });
  return validateSummary({ ...base, ...totals });
}
