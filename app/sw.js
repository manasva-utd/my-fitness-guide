// Keeps the app opening even with a weak connection, and shows the daily reminders.
// Always tries the network first, so updates show up straight away; falls back to the
// saved copy when offline.
const CACHE = "mfg-v2";
const SHELL = ["./", "index.html", "config.js", "supabase.js", "manifest.webmanifest", "icons/icon-192.png", "icons/icon-512.png"];

self.addEventListener("install", e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)));
  self.skipWaiting();
});
self.addEventListener("activate", e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))));
  self.clients.claim();
});
self.addEventListener("fetch", e => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== location.origin) return; // data and AI calls go straight to the internet
  e.respondWith(
    fetch(e.request)
      .then(res => { const copy = res.clone(); caches.open(CACHE).then(c => c.put(e.request, copy)); return res; })
      .catch(() => caches.match(e.request).then(m => m || caches.match("index.html")))
  );
});

/* ---------- Daily reminders ---------- */
// The reminder arrives with no words in it. The words are written here, on the phone,
// so they can be changed by updating the app and never leave your device.

const MORNING = [
  "Small things, done daily, beat big things done once.",
  "You don't have to be extreme, just consistent.",
  "The hardest part is putting your shoes on. Do that bit first.",
  "Discipline is choosing what you want most over what you want now.",
  "A good day starts with water and a plan.",
  "You're one workout away from a better mood.",
  "Progress hides in the boring days.",
  "Eat like you care about tomorrow's you.",
  "Strong is built slowly. Keep showing up.",
  "Today counts, even if it's an easy day.",
];

const EVENING = [
  "Rest is part of the training, not a break from it.",
  "Your body repairs while you sleep. Give it the time.",
  "Today's done. Tomorrow starts fresh.",
  "Sleep is the cheapest recovery there is.",
  "Switch off, wind down, let the day go.",
  "You did what you could today. That's enough.",
  "Muscles grow in the quiet hours.",
  "A good night's sleep is tomorrow's energy.",
];

const pick = list => list[Math.floor(Math.random() * list.length)];

function reminder() {
  const hour = new Date().getHours();
  const morning = hour < 15;                 // anything before mid-afternoon reads as a morning note
  return morning
    ? { title: "Good morning", body: pick(MORNING) + " Happy logging!" }
    : { title: "Good night", body: pick(EVENING) + " Rest, recharge, and happy logging tomorrow!" };
}

self.addEventListener("push", e => {
  // Some phones send a payload, most of ours won't. Either way we write the message here.
  let data = {};
  try { if (e.data) data = e.data.json(); } catch (_) { /* no payload is normal */ }
  const msg = reminder();
  e.waitUntil(self.registration.showNotification(data.title || msg.title, {
    body: data.body || msg.body,
    icon: "icons/icon-192.png",
    badge: "icons/icon-192.png",
    tag: "mfg-daily",                        // a new one replaces the old, so they never stack up
    renotify: true,
    data: { url: "./" },
  }));
});

self.addEventListener("notificationclick", e => {
  e.notification.close();
  e.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const c of all) {
      if (c.url.includes(self.registration.scope) && "focus" in c) return c.focus();
    }
    if (self.clients.openWindow) return self.clients.openWindow("./");
  })());
});
