import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { CampaignError } from "./campaigns.js";

// Only explicitly informational dashboard panels are customizable. Never add a
// safety check, reporting privilege or operational setting to either schema.
const cards = ["demand", "activity", "guide"];
const areas = {
  dashboard: {
    version: 1,
    schema: z.strictObject({
      cardIds: z
        .array(z.enum(cards))
        .max(cards.length)
        .refine((ids) => new Set(ids).size === ids.length),
    }),
    initial: () => ({ cardIds: [...cards] }),
  },
  tour: {
    version: 1,
    schema: z.strictObject({
      tourStep: z.enum(["catalog", "draft", "theme", "checkout", "orders"]),
      dismissed: z.boolean(),
      language: z.enum(["en", "es", "fr"]).optional(),
    }),
    initial: () => ({ tourStep: "catalog", dismissed: false }),
  },
};
const command = z.strictObject({
  action: z.literal("workspace"),
  area: z.enum(["dashboard", "tour"]),
  revision: z
    .int()
    .min(0)
    .max(Number.MAX_SAFE_INTEGER - 1),
  version: z.int().positive(),
  proof: z.string().regex(/^[a-f0-9]{64}$/),
  requestId: z.uuid(),
  values: z.unknown(),
});

export function migrateWorkspace(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS workspace_settings(
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      actor_tag TEXT NOT NULL,
      area TEXT NOT NULL CHECK(area IN ('tour','dashboard')),
      version INTEGER NOT NULL, revision INTEGER NOT NULL CHECK(revision>0),
      changed INTEGER NOT NULL, body TEXT NOT NULL CHECK(json_valid(body)),
      PRIMARY KEY(shop,actor_tag,area));
    CREATE TABLE IF NOT EXISTS workspace_commands(
      shop TEXT NOT NULL, actor_tag TEXT NOT NULL, area TEXT NOT NULL,
      request_tag TEXT NOT NULL, digest TEXT NOT NULL,
      revision INTEGER NOT NULL, changed INTEGER NOT NULL,
      PRIMARY KEY(shop,actor_tag,area,request_tag),
      FOREIGN KEY(shop,actor_tag,area)
        REFERENCES workspace_settings(shop,actor_tag,area) ON DELETE CASCADE);
  `);
}
function conflict() {
  throw new CampaignError("workspace_conflict", 409);
}

// The caller authenticates a fresh online staff session on every access.
// Never take identity, tenancy, eligibility or privileges from the request.
export function workspace(d, shop, subject, key, body) {
  if (
    !z
      .union([z.string().regex(/^[1-9]\d{0,23}$/), z.int().positive()])
      .safeParse(subject).success
  )
    throw new CampaignError("staff_access", 403);
  const installation = d.one(
    "select generation from installations where shop=?",
    shop,
  );
  if (!installation) throw new CampaignError("staff_access", 403);
  const tag = (...parts) =>
    createHmac("sha256", key)
      .update(
        JSON.stringify([
          "workspace-v1",
          shop,
          installation.generation,
          String(subject),
          ...parts,
        ]),
      )
      .digest("hex");
  const actor = tag("actor");
  const proof = (area, revision) =>
    tag("revision", area, areas[area].version, revision);
  const read = (area) => {
    const { version, schema, initial } = areas[area];
    const row = d.one(
      "SELECT version,revision,changed,body FROM workspace_settings WHERE shop=? AND actor_tag=? AND area=?",
      shop,
      actor,
      area,
    );
    const revision = row?.revision ?? 0;
    // A new tour starts from fresh evidence, even if the old one was skipped.
    const current = row?.version === version;
    return {
      version,
      revision,
      changed: current ? row.changed : null,
      proof: proof(area, revision),
      values: current ? schema.parse(JSON.parse(row.body)) : initial(),
    };
  };
  const snapshot = () => ({ dashboard: read("dashboard"), tour: read("tour") });
  if (body === undefined) return snapshot();
  if (body?.area !== "dashboard" && body?.area !== "tour")
    throw new CampaignError("invalid_area", 403);
  const cmd = command.parse(body);
  const { area, revision, version, requestId } = cmd;
  if (
    areas[area].version !== version ||
    !timingSafeEqual(
      Buffer.from(cmd.proof, "hex"),
      Buffer.from(proof(area, revision), "hex"),
    )
  )
    conflict();
  const values = areas[area].schema.parse(cmd.values);
  const request = tag("command", area, requestId);
  const digest = tag("input", area, version, revision, values);
  let receipt;
  d.atomic(() => {
    const saved = d.one(
      "SELECT revision,changed,digest FROM workspace_commands WHERE shop=? AND actor_tag=? AND area=? AND request_tag=?",
      shop,
      actor,
      area,
      request,
    );
    if (saved) {
      if (saved.digest !== digest) conflict();
      receipt = { revision: saved.revision, changed: saved.changed };
      return;
    }
    if (read(area).revision !== revision) conflict();
    const changed = Date.now(),
      next = revision + 1;
    d.run(
      `INSERT INTO workspace_settings(shop,actor_tag,area,version,revision,changed,body)
      VALUES(?,?,?,?,?,?,?) ON CONFLICT(shop,actor_tag,area) DO UPDATE SET
      version=excluded.version,revision=excluded.revision,changed=excluded.changed,body=excluded.body`,
      shop,
      actor,
      area,
      version,
      next,
      changed,
      JSON.stringify(values),
    );
    d.run(
      "INSERT INTO workspace_commands(shop,actor_tag,area,request_tag,digest,revision,changed) VALUES(?,?,?,?,?,?,?)",
      shop,
      actor,
      area,
      request,
      digest,
      next,
      changed,
    );
    // After 32 changes an old retry is rejected by revision, never reapplied.
    d.run(
      "DELETE FROM workspace_commands WHERE shop=? AND actor_tag=? AND area=? AND revision<=?",
      shop,
      actor,
      area,
      next - 32,
    );
    receipt = { revision: next, changed };
  });
  return { ...receipt, preferences: snapshot() };
}
