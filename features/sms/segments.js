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

export function countSegments(text) {
  let septets = 0;
  let plain = true;
  for (const char of text) {
    if (!gsm.has(char)) {
      plain = false;
      break;
    }
    septets += extended.includes(char) ? 2 : 1;
  }
  if (plain) return septets <= 160 ? 1 : Math.ceil(septets / 153);
  // UCS-2: length in UTF-16 code units.
  return text.length <= 70 ? 1 : Math.ceil(text.length / 67);
}
