// My Fitness Guide: "push" function.
// Sends the daily good-morning and good-night reminders to every phone that asked for them.
// Called twice a day by the Google Apps Script (the same one that sends the weekly email).
//
// Secrets it needs (Supabase → Edge Functions → Secrets):
//   WEEKLY_SECRET      the same long random password the Apps Script sends
//   VAPID_PUBLIC_KEY   the public half of your notification key (also goes in app/config.js)
//   VAPID_PRIVATE_JWK  the private half, as the JSON given to you in setup. Keep it secret.
//   VAPID_SUBJECT      optional, e.g. mailto:you@gmail.com. Used to identify you to Apple/Google.
//
// Turn OFF "Verify JWT" for this function. The WEEKLY_SECRET check below protects it instead.
//
// The reminder carries NO message text. The phone's own copy of the app writes the words,
// choosing morning or evening from the clock. That keeps this simple and means the words can
// change without touching anything here.

import { createClient } from "npm:@supabase/supabase-js@2";

const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const PUBLIC_KEY = Deno.env.get("VAPID_PUBLIC_KEY") ?? "";
const PRIVATE_JWK = Deno.env.get("VAPID_PRIVATE_JWK") ?? "";
const SUBJECT = Deno.env.get("VAPID_SUBJECT") || "mailto:fitness@example.com";

const b64url = (bytes: ArrayBuffer | Uint8Array) => {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let bin = "";
  for (const b of arr) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
const b64urlText = (text: string) => b64url(new TextEncoder().encode(text));

let signingKey: CryptoKey | null = null;
async function getKey() {
  if (signingKey) return signingKey;
  const jwk = JSON.parse(PRIVATE_JWK);
  signingKey = await crypto.subtle.importKey(
    "jwk",
    { kty: jwk.kty, crv: jwk.crv, d: jwk.d, x: jwk.x, y: jwk.y, ext: true, key_ops: ["sign"] },
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
  return signingKey;
}

// The push services (Google's, Apple's, Mozilla's) only accept a request that proves it came
// from the holder of the private key. That proof is a short signed token, valid for a few hours.
const tokenCache = new Map<string, { token: string; expires: number }>();
async function vapidToken(endpoint: string) {
  const audience = new URL(endpoint).origin;
  const cached = tokenCache.get(audience);
  if (cached && cached.expires > Date.now() + 60_000) return cached.token;

  const exp = Math.floor(Date.now() / 1000) + 6 * 60 * 60;   // six hours
  const header = b64urlText(JSON.stringify({ typ: "JWT", alg: "ES256" }));
  const payload = b64urlText(JSON.stringify({ aud: audience, exp, sub: SUBJECT }));
  const data = new TextEncoder().encode(`${header}.${payload}`);
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, await getKey(), data);
  const token = `${header}.${payload}.${b64url(sig)}`;
  tokenCache.set(audience, { token, expires: exp * 1000 });
  return token;
}

async function sendOne(endpoint: string) {
  const token = await vapidToken(endpoint);
  return await fetch(endpoint, {
    method: "POST",
    headers: {
      Authorization: `vapid t=${token}, k=${PUBLIC_KEY}`,
      TTL: "3600",                        // if the phone is off, give up after an hour
      "Content-Length": "0",
    },
    signal: AbortSignal.timeout(10_000),
  });
}

Deno.serve(async (req) => {
  const secret = Deno.env.get("WEEKLY_SECRET") ?? "";
  if (!secret || req.headers.get("x-weekly-secret") !== secret) return reply({ error: "forbidden" }, 403);
  if (!PUBLIC_KEY || !PRIVATE_JWK) return reply({ error: "not_configured" }, 500);

  let options: any = {};
  try { options = await req.json(); } catch { /* no body is fine */ }
  const onlyUser = options.userId ? String(options.userId) : null;

  const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  let query = admin.from("push_subscriptions").select("endpoint, user_id");
  if (onlyUser) query = query.eq("user_id", onlyUser);
  const { data: subs, error } = await query;
  if (error) return reply({ error: error.message }, 500);

  let sent = 0, gone = 0, failed = 0;
  const stale: string[] = [];

  await Promise.all((subs ?? []).map(async (sub: any) => {
    try {
      const res = await sendOne(sub.endpoint);
      if (res.status === 404 || res.status === 410) {
        // The phone uninstalled the app or turned reminders off at the system level.
        stale.push(sub.endpoint);
        gone++;
      } else if (res.ok || res.status === 201 || res.status === 202) {
        sent++;
      } else {
        failed++;
        console.error("Push refused", res.status, (await res.text()).slice(0, 200));
      }
    } catch (e) {
      failed++;
      const err = e as Error;
      console.error("Push failed", err?.name, err?.message);
    }
  }));

  // Tidy up phones that no longer exist, so we don't keep writing to them.
  if (stale.length) await admin.from("push_subscriptions").delete().in("endpoint", stale);

  console.log(`Reminders: ${sent} sent, ${gone} removed, ${failed} failed.`);
  return reply({ sent, removed: gone, failed });
});
