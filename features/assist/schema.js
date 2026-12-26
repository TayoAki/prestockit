// Shapes and limits for AI-assisted setup. Every limit here mirrors a field
// that already exists, so a confirmed draft always fits where it is pasted:
//   - storefront notes: 160 characters (preorder.liquid truncates at 160)
//   - button labels: 48 characters (preorder.liquid truncates at 48)
//   - mail subject and extra lines: 120 characters, the copyLine rule in mail.js
//   - offer name: 120 characters (draftName in campaigns.js)
import { z } from "zod";

export const LOCALES = ["en", "fr", "es"];
export const LIMITS = {
  prompt: 1200,
  promptBytes: 2400,
  note: 160,
  label: 48,
  line: 120,
  name: 120,
  summary: 400,
};

export const locale = z.enum(LOCALES);
export const locales = z
  .array(locale)
  .min(1)
  .max(LOCALES.length)
  .refine((list) => new Set(list).size === list.length);

// Same exclusions as copyLine in mail.js: no markup, no template blocks, no
// control or bidirectional override characters, no links or addresses, and
// nothing shaped like a phone number. The
// storefront notes use the same rule, so nothing drafted can carry a link.
const unsafe = /[<>\[\]\u0000-\u001F\u007F\u202A-\u202E\u2066-\u2069]/u;
const link = /(?:https?:|www\.|@)/i;
// Something shaped like a phone number: a run of digits and the separators
// people type between them that holds nine or more digits. Dates are taken
// out first so "2027-03-15" or "15/03/2027 - 20/03/2027" is not mistaken
// for one. No offer description, note or subject line needs such a number.
export function phoneLike(text) {
  const plain = String(text)
    .replace(/\b\d{4}-\d{2}-\d{2}\b/g, " date ")
    .replace(/\b\d{1,2}[/.]\d{1,2}[/.]\d{2,4}\b/g, " date ");
  for (const [run] of plain.matchAll(/\+?\d[\d\s().-]*\d/g))
    if (run.replace(/\D/g, "").length >= 9) return true;
  return false;
}
const clean = (s) => !unsafe.test(s) && !link.test(s) && !phoneLike(s);
const text = (max, min = 0) =>
  z
    .string()
    .transform((s) => s.trim())
    .pipe(z.string().min(min).max(max).refine(clean));

const mailCopy = z.strictObject({
  subject: text(LIMITS.line, 1),
  intro: text(LIMITS.line),
  closing: text(LIMITS.line),
});
export const storefrontCopy = z.strictObject({
  preorderNote: text(LIMITS.note),
  alertNote: text(LIMITS.note),
  signupNote: text(LIMITS.note),
});
const localized = z.strictObject({
  locale,
  ...storefrontCopy.shape,
  restock: mailCopy,
  delay: mailCopy,
});
export const offerPart = z.strictObject({
  name: text(LIMITS.name, 1),
  shipDate: z.iso.date().nullable(),
});
export const settingsPart = z.strictObject({
  cartReminder: z.enum(["none", "payment", "cancellation", "both"]),
  acknowledge: z.boolean(),
  choice: z.boolean(),
  messageStyle: z.enum(["plain", "accent"]),
});
export const buttonsPart = z.strictObject({
  buyLabel: text(LIMITS.label),
  notifyLabel: text(LIMITS.label),
});
export const mailPart = mailCopy;

// What the model must return, and what is stored and shown for review.
export const kit = z.strictObject({
  offer: offerPart,
  settings: settingsPart,
  buttons: buttonsPart,
  copy: z.array(localized).min(1).max(LOCALES.length),
  summary: text(LIMITS.summary),
});

// The JSON Schema sent as output_config.format. Structured outputs do not
// support length constraints, so lengths are stated in the prompt and
// enforced by the zod schema above after the response arrives.
const string = (description) => ({ type: "string", description });
const object = (properties) => ({
  type: "object",
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
});
const mailSchema = (what) =>
  object({
    subject: string(`Subject line of the ${what} email. 1 to 110 characters.`),
    intro: string(
      "One optional sentence shown above the required notices. At most 110 characters, or an empty string.",
    ),
    closing: string(
      "One optional sentence shown below the required notices. At most 110 characters, or an empty string.",
    ),
  });
export const outputSchema = object({
  offer: object({
    name: string(
      "Internal offer name the merchant sees in the app. 1 to 100 characters.",
    ),
    shipDate: {
      type: ["string", "null"],
      description:
        "Estimated ship date as YYYY-MM-DD, strictly after today. null when the merchant gave no date or it is ambiguous.",
    },
  }),
  settings: object({
    cartReminder: {
      type: "string",
      enum: ["none", "payment", "cancellation", "both"],
      description:
        "Reminder added to new preorder cart lines: payment and ship date, cancellation terms, both, or none.",
    },
    acknowledge: {
      type: "boolean",
      description:
        "Ask buyers to tick a box confirming the preorder terms before buying.",
    },
    choice: {
      type: "boolean",
      description:
        "Show a selector between preordering and a restock alert when both are available.",
    },
    messageStyle: {
      type: "string",
      enum: ["plain", "accent"],
      description:
        "How storefront notes look: plain text or with an accent line.",
    },
  }),
  buttons: object({
    buyLabel: string(
      "Custom preorder button label used in every language, at most 40 characters. Empty string to keep the translated default.",
    ),
    notifyLabel: string(
      "Custom restock alert button label used in every language, at most 40 characters. Empty string to keep the translated default.",
    ),
  }),
  copy: {
    type: "array",
    description: "Exactly one entry per requested language.",
    items: object({
      locale: { type: "string", enum: LOCALES },
      preorderNote: string(
        "Note beside the preorder button. At most 140 characters, or empty.",
      ),
      alertNote: string(
        "Note beside the restock alert signup. At most 140 characters, or empty.",
      ),
      signupNote: string(
        "Sentence appended to the on-page signup confirmation. At most 140 characters, or empty.",
      ),
      restock: mailSchema("back-in-stock alert"),
      delay: mailSchema("preorder shipping delay"),
    }),
  },
  summary: string(
    "Two or three sentences for the merchant, in the merchant's language, explaining the proposed settings. At most 350 characters.",
  ),
});

// Checks a model reply against the requested languages and today's date.
// Returns { kit, warnings } or null. Extra languages are dropped; a missing
// one fails the whole draft so the merchant never reviews a partial set.
export function acceptKit(raw, wanted, today) {
  const parsed = kit.safeParse(raw);
  if (!parsed.success) return null;
  const copy = [];
  for (const code of wanted) {
    const entries = parsed.data.copy.filter((entry) => entry.locale === code);
    if (entries.length !== 1) return null;
    copy.push(entries[0]);
  }
  const warnings = [];
  let { shipDate } = parsed.data.offer;
  if (shipDate !== null && !(shipDate > today && shipDate <= ahead(today))) {
    shipDate = null;
    warnings.push("ship_date");
  }
  return {
    kit: { ...parsed.data, offer: { ...parsed.data.offer, shipDate }, copy },
    warnings,
  };
}
// Two years, the furthest date a proposed ship date may be.
function ahead(today) {
  return String(Number(today.slice(0, 4)) + 2) + today.slice(4);
}

// App-owned storefront wording (apply.js). It is what the Preorder block
// reads from the app's own metafield, so it goes through the same rules as
// the kit: the same sanitiser, the same lengths. A missing field means "use
// the theme setting". Labels apply to every language, like the block's own.
const notes = z.strictObject({
  preorderNote: text(LIMITS.note, 1).optional(),
  alertNote: text(LIMITS.note, 1).optional(),
  signupNote: text(LIMITS.note, 1).optional(),
});
export const wording = z.strictObject({
  v: z.literal(1),
  labels: z
    .strictObject({
      buy: text(LIMITS.label, 1).optional(),
      notify: text(LIMITS.label, 1).optional(),
    })
    .optional(),
  en: notes.optional(),
  fr: notes.optional(),
  es: notes.optional(),
});
