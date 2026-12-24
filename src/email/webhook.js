// Checks that a webhook really comes from Resend. Resend signs webhooks with Svix:
// base64 HMAC-SHA256 over "<svix-id>.<svix-timestamp>.<raw body>", keyed with the base64 part of the whsec_ secret.
import { safeEqual } from "../util.js";

const TOLERANCE_S = 5 * 60;

export async function verifySvix(secret, { id, timestamp, signature }, body, nowMs = Date.now()) {
  if (!secret || !id || !timestamp || !signature) return false;
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(nowMs / 1000 - ts) > TOLERANCE_S) return false;
  let keyBytes;
  try {
    keyBytes = Uint8Array.from(atob(secret.replace(/^whsec_/, "")), (c) => c.charCodeAt(0));
  } catch {
    return false;
  }
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${id}.${timestamp}.${body}`)));
  let bin = "";
  for (const b of mac) bin += String.fromCharCode(b);
  const expected = btoa(bin);
  // The header can hold several "v1,<signature>" values (during secret rotation); any match is fine.
  return String(signature).split(" ").some((part) => {
    const [version, sig] = part.split(",");
    return version === "v1" && Boolean(sig) && safeEqual(sig, expected);
  });
}
