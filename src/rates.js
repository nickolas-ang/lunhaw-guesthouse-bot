// Room prices from the info sheet, used to show the owner a price estimate in booking alerts.
// Keep these in step with section 2 of src/knowledge.md.

export const ROOMS = [
  { name: "Standard Twin", match: ["twin"], low: 1900, high: 2500 },
  { name: "Pool View Double", match: ["pool"], low: 2400, high: 3200 },
  { name: "Deluxe King", match: ["deluxe", "king"], low: 2900, high: 3800 },
  { name: "Family Room", match: ["family"], low: 3600, high: 4600 },
  { name: "Standard Double", match: ["standard", "double"], low: 1800, high: 2400 },
];

// Peak nights add ₱500 per room: 20 Dec to 5 Jan every year, plus fixed weeks.
const PEAK_EXTRA = 500;
const PEAK_RANGES = [
  ["2027-02-05", "2027-02-12"], // Lunar New Year week 2027
  ["2027-03-21", "2027-03-28"], // Holy Week 2027
];
const LONG_STAY_NIGHTS = 7;
const LONG_STAY_DISCOUNT = 0.1;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86400000;

export function matchRoom(text) {
  const t = String(text || "").toLowerCase();
  if (!t) return null;
  // Check the more specific names first, so "pool view double" is not read as "standard double".
  for (const room of ROOMS) {
    if (room.match.some((word) => t.includes(word))) return room;
  }
  return null;
}

function isPeak(isoDay) {
  const md = Number(isoDay.slice(5, 7)) * 100 + Number(isoDay.slice(8, 10));
  if (md >= 1220 || md <= 105) return true;
  return PEAK_RANGES.some(([from, to]) => isoDay >= from && isoDay <= to);
}

function nightlyRate(room, isoDay) {
  const month = Number(isoDay.slice(5, 7));
  const highSeason = month === 12 || month <= 5;
  return (highSeason ? room.high : room.low) + (isPeak(isoDay) ? PEAK_EXTRA : 0);
}

// Returns null when the room or dates are unclear; otherwise an estimate the owner can check.
export function estimateStay(roomText, checkIn, checkOut) {
  const room = matchRoom(roomText);
  if (!room || !DATE_RE.test(checkIn || "") || !DATE_RE.test(checkOut || "")) return null;
  const start = Date.parse(checkIn + "T00:00:00Z");
  const end = Date.parse(checkOut + "T00:00:00Z");
  const nights = Math.round((end - start) / DAY_MS);
  if (!Number.isFinite(nights) || nights <= 0 || nights > 60) return null;
  let subtotal = 0;
  const rates = [];
  for (let i = 0; i < nights; i++) {
    const day = new Date(start + i * DAY_MS).toISOString().slice(0, 10);
    const rate = nightlyRate(room, day);
    rates.push(rate);
    subtotal += rate;
  }
  const discount = nights >= LONG_STAY_NIGHTS ? Math.round(subtotal * LONG_STAY_DISCOUNT) : 0;
  const sameRate = rates.every((r) => r === rates[0]);
  return {
    room: room.name,
    nights,
    perNight: sameRate ? rates[0] : null,
    subtotal,
    discount,
    total: subtotal - discount,
  };
}

export function peso(n) {
  return "₱" + Math.round(n).toLocaleString("en-US");
}
