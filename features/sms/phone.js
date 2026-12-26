// E.164 parsing, destination country, quiet hours and the price table.
// Everything here is data-driven: countries.json and prices.json.
import { readFileSync } from "node:fs";

const read = (name) =>
  JSON.parse(readFileSync(new URL(name, import.meta.url), "utf8"));
const geo = read("./countries.json");
const priceFile = read("./prices.json");
const canada = new Set(geo.nanp.CA.map(String));
const otherNanp = new Set(geo.nanp.other.map(String));

// Accepts only a full international number. Spaces, dots, hyphens and
// brackets that people type are removed. Nothing is guessed: a national
// number without "+" is refused rather than assigned a country.
export function parsePhone(input) {
  if (typeof input !== "string" || input.length > 32) return null;
  const e164 = input.replace(/[\s().-]/g, "");
  if (!/^\+[1-9]\d{6,14}$/.test(e164)) return null;
  const digits = e164.slice(1);
  let country = null;
  let area = null;
  for (const length of [3, 2, 1]) {
    const found = geo.callingCodes[digits.slice(0, length)];
    if (!found) continue;
    if (found !== "NANP") country = found;
    else {
      // North American numbers are exactly ten digits after the 1.
      if (!/^1[2-9]\d{2}[2-9]\d{6}$/.test(digits)) return null;
      area = digits.slice(1, 4);
      country = canada.has(area) ? "CA" : otherNanp.has(area) ? null : "US";
    }
    break;
  }
  return { e164, country, area };
}

// Price per segment in millionths of a US dollar, or null when the
// destination is not offered.
export function priceTable(env = {}) {
  const table = { ...priceFile.perSegmentMicros };
  if (env.SMS_PRICES) {
    let override;
    try {
      override = JSON.parse(env.SMS_PRICES);
    } catch {
      throw Error("SMS_PRICES must be a JSON object");
    }
    if (!override || typeof override !== "object" || Array.isArray(override))
      throw Error("SMS_PRICES must be a JSON object");
    for (const [country, usd] of Object.entries(override)) {
      if (!/^[A-Z]{2}$/.test(country)) throw Error("Invalid SMS price country");
      if (usd === null) delete table[country];
      else if (typeof usd === "number" && usd > 0 && usd <= 5)
        table[country] = Math.round(usd * 1e6);
      else throw Error("Invalid SMS price");
    }
  }
  // A destination needs both a price and known quiet hours.
  for (const country of Object.keys(table))
    if (!geo.countries[country]) delete table[country];
  return table;
}

function zones(country, area) {
  const entry = geo.countries[country];
  if (!entry) return null;
  return entry.areas?.[area] ?? entry.zones;
}
const minutes = (text) => {
  const [h, m] = text.split(":").map(Number);
  return h * 60 + m;
};
const formats = new Map();
function localMinutes(zone, at) {
  let format = formats.get(zone);
  if (!format)
    formats.set(
      zone,
      (format = new Intl.DateTimeFormat("en-GB", {
        timeZone: zone,
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      })),
    );
  const parts = format.formatToParts(new Date(at));
  const value = (type) => +parts.find((part) => part.type === type).value;
  return value("hour") * 60 + value("minute");
}

// True when a text may be sent now: the local time is inside the allowed
// window in every time zone the number could be in.
export function sendable(country, area, at) {
  const list = zones(country, area);
  if (!list) return false;
  const window = geo.countries[country].quiet ?? geo.quiet;
  const start = minutes(window.start);
  const end = minutes(window.end);
  return list.every((zone) => {
    const now = localMinutes(zone, at);
    return now >= start && now < end;
  });
}
// The next moment a text may be sent, in 15 minute steps. null when the
// destination has no window at all.
export function nextSendable(country, area, at) {
  const step = 900000;
  let time = Math.ceil(at / step) * step;
  for (let i = 0; i < 4 * 72; i++, time += step)
    if (sendable(country, area, time)) return time;
  return null;
}
