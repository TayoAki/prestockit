// SMS segment counting, as carriers and Twilio bill it.
const basic =
  "@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !\"#¤%&'()*+,-./0123456789:;<=>?¡" +
  "ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà";
const extended = "^{}\\[~]|€";
const gsm = new Set([...basic, ...extended]);
const punctuation = {
  "‘": "'",
  "’": "'",
  "‚": "'",
  "“": '"',
  "”": '"',
  "«": '"',
  "»": '"',
  "–": "-",
  "—": "-",
  "…": "...",
  "\u00a0": " ",
  "\u202f": " ",
  "\u2009": " ",
  "·": "-",
  "•": "-",
};

// Keep a message in the 7-bit alphabet where that is possible without
// changing its meaning: typographic punctuation becomes plain, and an
// accented letter outside the alphabet loses its accent. One such letter
// would otherwise more than double the number of billed segments.
export function gsmSafe(text) {
  let out = "";
  for (const char of text) {
    if (gsm.has(char)) out += char;
    else if (punctuation[char] !== undefined) out += punctuation[char];
    else {
      const bare = char.normalize("NFD").replace(/\p{M}+/gu, "");
      out += bare && [...bare].every((c) => gsm.has(c)) ? bare : char;
    }
  }
  return out;
}

// Segments as carriers (and Twilio) bill them. A message that fits one
// segment uses the whole of it: 160 septets or 70 UTF-16 units. A longer one
// is split into parts of 153 septets or 67 units, because each part carries
// a header. A part is never split inside a character: a two-septet escaped
// character (^{}\[~]|€) or a surrogate pair (an emoji) that does not fit
// the rest of a part moves whole to the next part, so the count can be one
// more than length / 153 or length / 67 suggests.
export function countSegments(text) {
  const sizes = [];
  let plain = true;
  for (const char of text) {
    if (!gsm.has(char)) {
      plain = false;
      break;
    }
    sizes.push(extended.includes(char) ? 2 : 1);
  }
  let single = 160;
  let part = 153;
  if (!plain) {
    // UCS-2: one unit per UTF-16 code unit, two for a surrogate pair.
    sizes.length = 0;
    for (const char of text) sizes.push(char.length);
    single = 70;
    part = 67;
  }
  const total = sizes.reduce((sum, size) => sum + size, 0);
  if (total <= single) return 1;
  let parts = 1;
  let used = 0;
  for (const size of sizes) {
    if (used + size > part) {
      parts++;
      used = 0;
    }
    used += size;
  }
  return parts;
}

// Which alphabet a text is billed in. For tests and the panel.
export const encodingOf = (text) =>
  [...text].every((char) => gsm.has(char)) ? "GSM-7" : "UCS-2";
