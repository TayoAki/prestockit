// Optional, staging-only rendezvous. We have one staging replica, one authorized
// dev store and at most one inspection in progress. Nothing survives a restart.
import { timingSafeEqual } from "node:crypto";
import { z } from "zod";

const id = z.string().regex(/^[1-9][0-9]{0,23}$/);
const target = z.object({
  shop: z.literal("themelizard.myshopify.com"),
  product: id,
  variant: id,
  template: z.string().regex(/^product(?:\.[a-zA-Z0-9_-]{1,100})?$/),
  surface: z.enum(["live", "preview"]),
  nonce: z.uuidv4(),
});
const request = target
  .extend({
    handle: z.string().regex(/^[a-z0-9][a-z0-9-]{0,254}$/),
    theme: id.nullable(),
  })
  .strict()
  .refine((row) => (row.surface === "live") === (row.theme === null));
const proof = target
  .extend({
    theme: id,
    total: z.int().min(0).max(1000),
    visible: z.int().min(0).max(1000),
    mounted: z.boolean(),
  })
  .strict()
  .refine((row) => row.visible <= row.total);
const receipt = z.union([
  proof,
  z.object({ nonce: z.uuidv4(), error: z.literal("unavailable") }).strict(),
]);

let enqueue;
export async function remotePlacement(payload) {
  if (!enqueue) throw Error("Placement worker disabled");
  return enqueue(request.parse(payload));
}
export function registerPlacementRelay(app, env) {
  if (
    env.NODE_ENV !== "staging" ||
    !/^[\x21-\x7e]{32,512}$/.test(env.PLACEMENT_RELAY_TOKEN || "")
  )
    return;
  const key = Buffer.from("Bearer " + env.PLACEMENT_RELAY_TOKEN);
  let active, waiter;
  const poll = z.strictObject({ waitMs: z.int().min(1).max(15000).optional() });
  function claim(res) {
    if (
      !active ||
      active.claimed ||
      active.deadline <= Date.now() ||
      res.destroyed
    )
      return false;
    active.claimed = true;
    res.json(active.input);
    return true;
  }
  enqueue = (input) =>
    new Promise((resolve, reject) => {
      if (active) return reject(Error("Placement worker busy"));
      const deadline = Date.now() + 25000;
      const timer = setTimeout(() => complete(), 25000);
      timer.unref();
      const complete = (data) => {
        clearTimeout(timer);
        active = undefined;
        if (data) resolve(data);
        else reject(Error("Placement unavailable"));
      };
      active = { input, deadline, claimed: false, complete };
      waiter?.(true);
    });
  function authorize(req, res, next) {
    res.set("Cache-Control", "no-store");
    const given = Buffer.from(req.get("Authorization") || "");
    if (
      req.headersDistinct.authorization?.length !== 1 ||
      given.length !== key.length ||
      !timingSafeEqual(given, key)
    )
      return res.sendStatus(401);
    if (!req.is("application/json")) return res.sendStatus(415);
    if (Object.keys(req.query).length) return res.sendStatus(400);
    next();
  }
  app.post("/placement-relay/next", authorize, (req, res) => {
    const params = poll.safeParse(req.body);
    if (!params.success) return res.sendStatus(400);
    if (waiter) return res.sendStatus(409);
    if (claim(res)) return;
    const wait = params.data.waitMs;
    if (!wait) return res.sendStatus(204);

    // One idle authenticated worker can wait for an editor or scheduled job.
    // Unregister on disconnect. Only a live reply can consume an assignment.
    const close = () => done(false);
    const done = (deliver) => {
      if (waiter !== done) return;
      waiter = undefined;
      clearTimeout(timer);
      res.off("close", close);
      if (!res.destroyed && !(deliver && claim(res))) res.sendStatus(204);
    };
    const timer = setTimeout(close, wait);
    timer.unref();
    waiter = done;
    res.once("close", close);
  });
  app.post("/placement-relay/result", authorize, (req, res) => {
    const parsed = receipt.safeParse(req.body);
    if (!parsed.success) return res.sendStatus(400);
    const result = parsed.data;
    if (
      !active?.claimed ||
      active.deadline <= Date.now() ||
      result.nonce !== active.input.nonce
    )
      return res.sendStatus(409);
    if (result.error) {
      active.complete();
    } else {
      const expected = active.input;
      if (
        Object.keys(target.shape).some((k) => result[k] !== expected[k]) ||
        (expected.theme && result.theme !== expected.theme)
      )
        return res.sendStatus(409);
      active.complete(result);
    }
    return res.sendStatus(204);
  });
}
