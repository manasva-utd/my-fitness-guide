// My Fitness Guide: "ai" function.
// Runs on Supabase. Takes a request from a logged-in family member, asks Google Gemini, and returns clean JSON.
// Your Gemini key stays here on the server, never on anyone's phone.
//
// Secrets it needs (Supabase → Edge Functions → Secrets):
//   GEMINI_API_KEY   your free key from https://aistudio.google.com
//   GEMINI_MODEL     optional, comma-separated list, tried in order. Default is the Flash-Lite models,
//                    which get about 500 free requests a day, versus about 20 for the big Flash models.
//                    Named exactly, not by "-latest" nicknames, because a nickname can point at a model with a
//                    tiny free allowance. The last two are nicknames kept only as a safety net for the day the
//                    named ones retire. You can change the order any time in Secrets, with no redeploy.
//
// Optional backup provider, used only when Google says no. Any service with an
// OpenAI-style API works: OpenRouter, Groq, Cerebras, Mistral and so on.
//   FALLBACK_API_URL   e.g. https://openrouter.ai/api/v1/chat/completions
//   FALLBACK_API_KEY   that service's key
//   FALLBACK_MODEL     that service's model name. You can list several, separated by commas, and
//                      they're tried in order. Free models come and go, so a spare is worth having.
//                      Put one that can read photos first, or the camera button loses its backup.

import { createClient } from "npm:@supabase/supabase-js@2";

let CORS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-region, x-supabase-api-version",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

const GEMINI_KEY = Deno.env.get("GEMINI_API_KEY") ?? "";
// Lite models carry the big free daily allowance (about 500 a day each); the heavier Flash
// models only get about 20 a day, so anything without "lite" in its name is kept for last.
const MODELS = (Deno.env.get("GEMINI_MODEL") || "gemini-3.5-flash-lite,gemini-3.1-flash-lite,gemini-flash-lite-latest,gemini-flash-latest")
  .split(",").map((m) => m.trim()).filter(Boolean);
const splitList = (v: string) => v.split(",").map((m) => m.trim()).filter(Boolean);
// Two backup services can be set up, tried in order. They're separate free pools, so when one
// is busy the other usually isn't. Any OpenAI-style service works (Groq, OpenRouter, Cerebras...).
type Backup = { name: string; url: string; key: string; models: string[]; vision: string[] };
const BACKUPS: Backup[] = [
  { name: "backup 1", url: Deno.env.get("FALLBACK_API_URL") ?? "", key: Deno.env.get("FALLBACK_API_KEY") ?? "",
    models: splitList(Deno.env.get("FALLBACK_MODEL") ?? ""), vision: splitList(Deno.env.get("FALLBACK_VISION_MODEL") ?? "") },
  { name: "backup 2", url: Deno.env.get("FALLBACK2_API_URL") ?? "", key: Deno.env.get("FALLBACK2_API_KEY") ?? "",
    models: splitList(Deno.env.get("FALLBACK2_MODEL") ?? ""), vision: splitList(Deno.env.get("FALLBACK2_VISION_MODEL") ?? "") },
].filter((b) => b.url && b.key && (b.models.length || b.vision.length));
const anyBackup = () => BACKUPS.length > 0;
// A model the service says we can't use is remembered here, so we stop asking for it.
const DEAD_BACKUP = new Set<string>();

class AIError extends Error {}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Google's own advice for 429 and 503: short timeout, few retries, backoff with jitter.
const ATTEMPTS = 2;                 // per model
const MAX_MODELS = 2;               // how many Gemini models one request may try
// If Gemini hasn't answered within this, start the backup provider ALONGSIDE it and take
// whichever replies first. That way a slow Google never leaves the phone waiting.
const HEDGE_MS = 4_000;
const BACKUP_TIMEOUT_MS = 13_000;   // per backup model, so one slow model can't eat the whole budget
const TIMEOUT_MS = 10_000;          // one attempt; photos get double. A healthy model answers
                                    // in 2-8s, so 10s is patient enough without wasting the budget.
const DEADLINE_MS = 32_000;         // give up overall, so the app never hangs on a spinner
const backoff = (attempt: number) => Math.min(4000, 600 * 2 ** (attempt - 1)) + Math.random() * 400;
// Never let one attempt's timeout run past the overall budget, or the phone's connection
// drops before this function can answer.
const timeoutFor = (deadline: number, image?: unknown) =>
  Math.min(image ? TIMEOUT_MS * 2 : TIMEOUT_MS, deadline - Date.now());
const retryAfterMs = (res: Response) => {
  const h = Number(res.headers.get("retry-after"));
  return Number.isFinite(h) && h > 0 && h <= 20 ? h * 1000 : 0; // only honour short waits
};
// A 429 can mean two very different things: too many requests this MINUTE (clears in seconds)
// or the whole day's free allowance is gone (clears at midnight Pacific time).
const isDailyLimit = (body: string) => /per\s?day|perday|daily/i.test(body);
// Next midnight Pacific, which is 08:00 UTC, give or take an hour for daylight saving.
function nextDailyReset() {
  const now = new Date();
  const reset = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 8, 0, 0));
  if (reset.getTime() <= now.getTime()) reset.setUTCDate(reset.getUTCDate() + 1);
  return reset.getTime();
}

// Gemini models think before answering, and how you ask them not to has changed between
// model families and API versions. Rather than hard-code one spelling, try these in order
// and remember per model which one it accepted. A rejected spelling costs one quick 400.
const THINKING_SETTINGS: { label: string; cfg: Record<string, unknown> }[] = [
  { label: "thinkingLevel minimal", cfg: { thinkingConfig: { thinkingLevel: "minimal" } } },
  { label: "thinkingLevel low", cfg: { thinkingConfig: { thinkingLevel: "low" } } },
  { label: "thinking_level minimal", cfg: { thinking_level: "minimal" } },
  { label: "thinkingBudget 0", cfg: { thinkingConfig: { thinkingBudget: 0 } } },
  { label: "no thinking setting", cfg: {} },
];

type ModelState = {
  setting: number;         // which THINKING_SETTINGS entry this model accepts
  minuteCoolUntil: number; // too many requests a minute: skip briefly
  dayBlockedUntil: number; // daily allowance gone: skip until it resets
  slowUntil: number;       // it timed out on us: rest it for a few minutes
  lastMs: number;          // how long its last good answer took, so the quick ones go first
  unsupported: boolean;    // 404: this key cannot use the model at all
};
const SLOW_REST_MS = 5 * 60_000;
const MEM = new Map<string, ModelState>();
const memOf = (model: string): ModelState => {
  let m = MEM.get(model);
  if (!m) { m = { setting: 0, minuteCoolUntil: 0, dayBlockedUntil: 0, slowUntil: 0, lastMs: 0, unsupported: false }; MEM.set(model, m); }
  return m;
};
function configFor(model: string) {
  const base: any = { responseMimeType: "application/json", temperature: 0.3, maxOutputTokens: 1500 };
  return { ...base, ...THINKING_SETTINGS[memOf(model).setting].cfg };
}
const settingRejected = (detail: string) =>
  /unknown name|cannot find field|invalid value|invalid enum|not supported|thinking/i.test(detail);

// Spread the work so one model's daily allowance isn't the whole app's limit, but don't keep
// walking into a model that just timed out. The quick Lite models take turns going first;
// a model that timed out rests for a few minutes; heavier models come last.
let turn = 0;
function modelOrder() {
  const now = Date.now();
  const ok = (m: string, ignoreSlow = false) => {
    const s = memOf(m);
    return !s.unsupported && s.dayBlockedUntil < now && s.minuteCoolUntil < now && (ignoreSlow || s.slowUntil < now);
  };
  // Models that just timed out stay OUT. If that leaves nothing, the caller goes straight
  // to the backup provider instead of walking into the same slow models again.
  // (A model resting only for the minute limit is still worth a try if nothing else is free.)
  const pool = MODELS.filter((m) => ok(m)).length
    ? MODELS.filter((m) => ok(m))
    : MODELS.filter((m) => { const st = memOf(m); return !st.unsupported && st.dayBlockedUntil < now && st.slowUntil < now; });
  const speed = (m: string) => memOf(m).lastMs || 8000;          // untried models sit in the middle
  const lite = pool.filter((m) => /lite/i.test(m)).sort((a, b) => speed(a) - speed(b));
  const heavy = pool.filter((m) => !/lite/i.test(m)).sort((a, b) => speed(a) - speed(b));
  // Take turns between the quickest couple, so their daily allowances are used evenly.
  const front = lite.slice(0, 2), rest = lite.slice(2);
  const start = front.length ? turn++ % front.length : 0;
  return [...front.slice(start), ...front.slice(0, start), ...rest, ...heavy].slice(0, MAX_MODELS);
}

function parseJson(text: string, where: string) {
  try {
    return JSON.parse(text.replace(/```json|```/g, "").trim());
  } catch {
    console.error("Non-JSON answer from", where, text.slice(0, 300));
    return null;
  }
}

// Backup services, OpenAI-style. Only used when Gemini is slow or every model has failed.
// Walks each service and each of its models: free pools get busy, so spares matter.
async function askFallback(prompt: string, image?: { mime: string; data: string }, msLeft = TIMEOUT_MS): Promise<any> {
  if (!anyBackup()) return null;
  if (msLeft < 2500) { console.warn("No time left for the backup services"); return null; }

  const content: any[] = [{ type: "text", text: prompt }];
  if (image) content.push({ type: "image_url", image_url: { url: `data:${image.mime};base64,${image.data}` } });
  const deadline = Date.now() + msLeft;

  for (const service of BACKUPS) {
    // For a photo, only models that can see are any use. For text, vision models can help too,
    // so they go on the end of the queue as a last resort.
    const list = image
      ? (service.vision.length ? service.vision : service.models)
      : [...new Set([...service.models, ...service.vision])];
    const usable = list.filter((m) => !DEAD_BACKUP.has(service.name + "|" + m));
    if (!usable.length) continue;

    for (const model of usable) {
      const remaining = deadline - Date.now();
      if (remaining < 3000) { console.warn("No time left for backup model", model); return null; }
      // Each model gets its own slice, so a slow one still leaves room for the next.
      const left = Math.min(image ? BACKUP_TIMEOUT_MS * 2 : BACKUP_TIMEOUT_MS, remaining);

      const send = (withJsonMode: boolean) => fetch(service.url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${service.key}` },
        body: JSON.stringify({
          model,
          messages: [{ role: "user", content }],
          temperature: 0.3,
          ...(withJsonMode ? { response_format: { type: "json_object" } } : {}),
        }),
        signal: AbortSignal.timeout(left),
      });

      try {
        let res = await send(true);
        if (res.status === 400) res = await send(false);   // some models don't support JSON mode
        if (res.status === 429) {
          // The shared free pool is briefly full. It says to retry shortly, so we do, once.
          const detail = await res.text();
          console.warn("Backup model busy", service.name, model, detail.slice(0, 120));
          if (deadline - Date.now() > 6000) {
            await sleep(2500);
            res = await send(true);
            if (res.status === 400) res = await send(false);
          }
        }
        if (!res.ok) {
          const detail = await res.text();
          console.error("Backup model refused", service.name, model, res.status, detail.slice(0, 200));
          // 404 "no such model" or "not available for free" means this name is gone for good.
          if (res.status === 404 || /no endpoints|deprecat|unavailable for free|does not exist/i.test(detail)) {
            DEAD_BACKUP.add(service.name + "|" + model);
          }
          continue;                                        // try the next one
        }
        const out = await res.json();
        const parsed = parseJson(out?.choices?.[0]?.message?.content ?? "", model);
        if (parsed && typeof parsed === "object") {
          parsed.__backup = true;                          // so the app can say so
          console.log("Answered by", service.name, model);
          return parsed;
        }
      } catch (e) {
        const err = e as Error;
        console.error("Backup model failed", service.name, model, err?.name, err?.message);
      }
    }
  }
  return null;
}

async function askGeminiChain(prompt: string, image: { mime: string; data: string } | undefined, deadline: number, report: { code: string }): Promise<any> {
  let last = "unavailable", sawDailyLimit = false, sawMinuteLimit = false, keyBad = false;
  for (const model of modelOrder()) {
    if (timeoutFor(deadline, image) < 3000) { console.warn("Out of time before trying", model); break; }
    const mem = memOf(model);
    const parts: any[] = [{ text: prompt }];
    if (image) parts.push({ inline_data: { mime_type: image.mime, data: image.data } });

    let res: Response | null = null;
    let wait = 0, outOfDay = false, outOfMinute = false, giveUpOnModel = false;
    let busyRetries = 0, settingSteps = 0, minuteRetries = 0;
    while (true) {
      if (wait) {
        if (Date.now() + wait > deadline - 3000) { console.warn("Out of time, stopping retries"); break; }
        await sleep(wait);
        wait = 0;
      }
      // Keep half the remaining budget for the other models, so one slow model can't eat it all.
      const left = deadline - Date.now();
      const ms = Math.min(image ? TIMEOUT_MS * 2 : TIMEOUT_MS, Math.max(6000, Math.floor(left / 2)));
      if (left < 8000) { console.warn("Out of time, stopping retries"); break; }
      const started = Date.now();
      try {
        res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-goog-api-key": GEMINI_KEY },
          body: JSON.stringify({ contents: [{ role: "user", parts }], generationConfig: configFor(model) }),
          signal: AbortSignal.timeout(ms),
        });
      } catch (e) {
        const err = e as Error;
        console.error("Could not reach Google", model, "after", Date.now() - started, "ms", err?.name, err?.message);
        // A timeout means this model is congested right now. Rest it and move straight to the
        // next model, instead of spending the whole budget waiting on the same one.
        mem.slowUntil = Date.now() + SLOW_REST_MS;
        res = null;
        last = "cant_reach_google";
        giveUpOnModel = true;
        break;
      }
      const tookMs = Date.now() - started;
      if (res.ok) mem.lastMs = tookMs;
      console.log("Google replied", res.status, "for", model, "in", tookMs, "ms", "using", THINKING_SETTINGS[mem.setting].label);
      if (res.status === 429) {
        const detail = await res.text();
        if (isDailyLimit(detail)) {
          outOfDay = true;
          mem.dayBlockedUntil = nextDailyReset();   // don't waste more calls on it today
          console.warn("Daily free limit reached on", model, "- skipping it until it resets");
          break;
        }
        outOfMinute = true;
        mem.minuteCoolUntil = Date.now() + 60_000;  // let the next request use another model
        if (minuteRetries++ >= 1) { console.warn("Still too many requests a minute on", model, "- moving on"); break; }
        wait = retryAfterMs(res) || 3000;
        console.warn("Too many requests a minute on", model, "waiting", Math.round(wait / 1000), "s");
        continue;
      }
      if (res.status === 404) {
        mem.unsupported = true;                     // this key simply doesn't have this model
        console.warn("Model not available to this key", model);
        last = "model_gone";
        giveUpOnModel = true;
        break;
      }
      if (res.status === 400) {
        const detail = await res.text();
        if (/api key/i.test(detail)) { keyBad = true; last = "bad_key"; giveUpOnModel = true; break; } // other Gemini models will fail the same way
        // The thinking setting wasn't understood. Step to the next spelling and ask again.
        if (settingRejected(detail) && mem.setting < THINKING_SETTINGS.length - 1 && settingSteps++ < THINKING_SETTINGS.length) {
          mem.setting++;
          console.warn("Model rejected", THINKING_SETTINGS[mem.setting - 1].label, "on", model, "- trying", THINKING_SETTINGS[mem.setting].label);
          continue;
        }
        console.error("Gemini error", model, 400, detail);
        last = "gemini_400";
        giveUpOnModel = true;
        break;
      }
      if (res.status >= 500 || res.status === 408) {
        console.warn("Gemini busy", model, res.status);
        if (busyRetries++ >= 1) { last = "busy"; break; }   // one retry, then let another model try
        wait = retryAfterMs(res) || backoff(busyRetries);
        continue;
      }
      break; // a real answer
    }
    if (keyBad) break;              // the key itself is the problem: go straight to the backup
    if (giveUpOnModel) continue;
    if (outOfDay) { sawDailyLimit = true; continue; }        // try the next model instead
    if (!res) { last = "cant_reach_google"; continue; }
    if (res.status === 429) { if (outOfMinute) sawMinuteLimit = true; continue; }
    if (!res.ok) {
      const detail = await res.text();
      console.error("Gemini error", model, res.status, detail);
      if (res.status === 403) { keyBad = true; last = "bad_key"; continue; }
      last = res.status >= 500 ? "busy" : `gemini_${res.status}`;
      continue;
    }
    const out = await res.json();
    const text = (out?.candidates?.[0]?.content?.parts ?? []).map((p: any) => p.text ?? "").join("");
    const finish = out?.candidates?.[0]?.finishReason;
    if (finish && finish !== "STOP") console.warn("Answer ended early", model, finish);
    const parsed = parseJson(text, model);
    if (parsed) {
      mem.slowUntil = 0;
      console.log("Answered by", model);
      return parsed;
    }
    last = "bad_answer";
  }
  report.code = keyBad ? "bad_key"
    : sawDailyLimit ? "rate_limited_day"
    : sawMinuteLimit ? "rate_limited_minute"
    : last;
  console.warn("No Gemini model could answer (" + report.code + ").");
  return null;
}

/**
 * Asks Gemini and, if Gemini is slow, asks the backup provider at the same time.
 * Whichever answers first wins, so a congested Google never leaves the phone waiting.
 */
async function askAI(prompt: string, image?: { mime: string; data: string }): Promise<any> {
  const deadline = Date.now() + DEADLINE_MS;
  const report = { code: "unavailable" };
  const order = modelOrder();

  // Nothing usable right now (all resting or used up)? Don't waste time: go straight to the backup.
  if (!order.length) {
    console.warn("Every Gemini model is resting or used up. Using the backup provider straight away.");
    const quick = await askFallback(prompt, image, Math.max(12_000, deadline - Date.now()));
    if (quick) return quick;
    throw new AIError("rate_limited_day");
  }

  let backupStarted = false;
  const startBackup = () => {
    if (backupStarted) return null;
    backupStarted = true;
    console.warn("Gemini is taking a while. Asking the backup provider as well.");
    // Its own budget, measured from now, so Gemini's slowness doesn't shrink it.
    return askFallback(prompt, image, Math.max(14_000, deadline + 8_000 - Date.now()));
  };

  const gemini = askGeminiChain(prompt, image, deadline, report);
  // Start the backup after a short wait, unless Gemini has already finished.
  let hedgeTimer: number | undefined;
  const hedged: Promise<any> = new Promise((resolve) => {
    hedgeTimer = setTimeout(() => { const p = startBackup(); p ? p.then(resolve, () => resolve(null)) : resolve(null); }, HEDGE_MS);
  });
  gemini.finally(() => clearTimeout(hedgeTimer));

  const winner = await firstAnswer([gemini, hedged]);
  if (winner) return winner;

  // Both came back empty. If the backup never got going, give it one last try.
  if (!backupStarted) {
    const p = startBackup();
    const late = p ? await p.catch(() => null) : null;
    if (late) return late;
  }
  console.error("Neither Gemini nor the backup provider could answer.");
  throw new AIError(report.code);
}

// Resolves with the first promise to produce a real answer, or null if none do.
function firstAnswer(promises: Promise<any>[]): Promise<any> {
  return new Promise((resolve) => {
    let left = promises.length, done = false;
    if (!left) return resolve(null);
    for (const p of promises) {
      Promise.resolve(p).then(
        (v) => {
          if (v != null && !done) { done = true; resolve(v); }
          else if (--left === 0 && !done) { done = true; resolve(null); }
        },
        () => { if (--left === 0 && !done) { done = true; resolve(null); } },
      );
    }
  });
}

const str = (v: unknown, max = 200) => String(v ?? "").slice(0, max);
const n = (v: unknown) => { const x = Number(v); return Number.isFinite(x) ? x : null; };

function cleanItems(raw: any) {
  const items = Array.isArray(raw?.items) ? raw.items : [];
  return items.slice(0, 12).map((i: any) => ({
    name: str(i?.name, 80),
    amount: n(i?.amount) ?? 1,
    unit: str(i?.unit || "serving", 12),
    kcal: Math.round(n(i?.kcal) ?? -1),
    protein: Math.round((n(i?.protein) ?? -1) * 10) / 10,
  })).filter((i: any) => i.name && i.kcal >= 0 && i.protein >= 0);
}

const ITEMS_SHAPE = `{"items": [{"name": string (English food name, title case), "amount": number, "unit": string (one of g, ml, piece, katori, cup, plate, tbsp, tsp, scoop, serving), "kcal": number (total for that amount), "protein": number (total grams, one decimal)}], "note": string (under 15 words: your main assumption)}`;

const HOUSE_SIZES = `If a unit is piece, katori, cup, plate, tbsp, tsp or scoop, convert to grams first using typical Indian household sizes (1 katori of cooked dal or sabzi is about 150 g, 1 medium roti is about 40 g, 1 plate of cooked rice is about 200 g). Give totals for the whole amount eaten, not per 100 g.`;

async function handle(task: string, body: any) {
  if (task === "food_text") {
    const name = str(body.name, 300).replace(/"/g, "'");
    const amount = n(body.amount);
    const unit = str(body.unit, 12);
    if (!name) return { error: "bad_request" };
    const prompt = `You are a nutrition lookup tool for an Indian family. Work out calories and protein using standard nutrition tables (Indian Food Composition Tables 2017 and USDA FoodData Central), assuming normal Indian home cooking with a usual amount of oil or ghee.
What they ate: "${name}"
${amount && amount > 0 ? `Amount: ${amount} ${unit}` : `No separate amount was given. If the text itself says how much (for example "2 roti"), use that. Otherwise assume one normal home serving and say so in the note.`}
The text may be in English, Hindi or Hinglish, and may list more than one food. Return one item per distinct food.
${HOUSE_SIZES}
Reply with JSON only, exactly this shape: ${ITEMS_SHAPE}`;
    const out = await askAI(prompt);
    return { items: cleanItems(out), note: str(out?.note, 120), via: out?.__backup ? "backup" : "gemini" };
  }

  if (task === "food_photo") {
    const data = str(body.image, 3_000_000);
    const mime = ["image/jpeg", "image/png", "image/webp"].includes(body.mime) ? body.mime : "image/jpeg";
    if (data.length < 100) return { error: "bad_request" };
    const hint = str(body.hint, 200).replace(/"/g, "'");
    const prompt = `Look at this photo of food eaten by someone in an Indian family. Identify each food you can see and estimate its portion from the size of the plate, bowl, katori and utensils. Then estimate calories and protein using standard nutrition tables, assuming normal Indian home cooking with a usual amount of oil or ghee.
${hint ? `The person says the food is: "${hint}". Trust this for what the food is, and use the photo for portions.` : ""}
${HOUSE_SIZES}
If there is no food in the photo, reply {"items": [], "note": "no food"}.
Reply with JSON only, exactly this shape: ${ITEMS_SHAPE}`;
    const out = await askAI(prompt, { mime, data });
    return { items: cleanItems(out), note: str(out?.note, 120), via: out?.__backup ? "backup" : "gemini" };
  }

  if (task === "meal_day") {
    const kcal = Math.min(4000, Math.max(1200, n(body.targetKcal) ?? 1800));
    const protein = Math.min(250, Math.max(40, n(body.proteinG) ?? 120));
    const wishes = str(body.wishes, 400) || "none";
    const prompt = `You plan food for an Indian vegetarian household: no meat, fish or eggs; dairy is fine. Plan ONE day of home-style Indian meals totalling about ${kcal} kcal (within 75 kcal) with at least ${protein} g protein. Use everyday foods such as dal, paneer, soya chunks, chana, rajma, curd, hung curd, tofu, besan, moong, sattu, sprouts, roti, rice and sabzi. Use 4 or 5 meals named from: Breakfast, Mid-morning, Lunch, Snack, Dinner. Put the portion size in each item name, for example "Paneer bhurji (100 g paneer)". Give realistic calories and protein for each item. The person's wishes: ${wishes}.
Reply with JSON only, exactly this shape: {"title": string (short, e.g. "Chole and paneer day"), "meals": [{"name": string, "items": [{"name": string, "kcal": number, "protein": number}]}]}`;
    return await askAI(prompt);
  }

  if (task === "workout") {
    const wishes = str(body.wishes, 400) || "none";
    const prompt = `You are a strength and conditioning coach. Plan ONE gym session lasting 45 to 50 minutes in total, including a warm-up and a cool-down. The person's weekly plan already has push, pull and leg strength days, a HIIT and core day, a full-body circuit day and a steady cardio day, so make something that fits alongside those. Write each block's detail in plain English with sets and reps, or work and rest times. The person's wishes: ${wishes}.
Reply with JSON only, exactly this shape: {"title": string (short), "focus": string (a few words), "type": "Strength" | "HIIT" | "Cardio" | "Mixed", "estBurn": number (rough kcal), "blocks": [{"name": string, "detail": string, "min": number}]}. The "min" values must add up to between 45 and 50.`;
    return await askAI(prompt);
  }

  if (task === "diagnose") {
    // Asks every model one tiny question, all at the same time so the check takes seconds.
    // Works out which thinking setting each model accepts, and remembers it for real lookups.
    const results = await Promise.all(MODELS.map(async (model) => {
      const mem = memOf(model);
      let status = 0, note = "", tookMs = 0;
      for (let tries = 0; tries < THINKING_SETTINGS.length; tries++) {
        const started = Date.now();
        try {
          const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-goog-api-key": GEMINI_KEY },
            body: JSON.stringify({
              contents: [{ role: "user", parts: [{ text: 'Reply with JSON only: {"ok":true}' }] }],
              generationConfig: configFor(model),
            }),
            signal: AbortSignal.timeout(15_000),
          });
          status = res.status;
          tookMs = Date.now() - started;
          if (status === 200) {
            mem.lastMs = tookMs; mem.slowUntil = 0;
            note = `Working in ${(tookMs / 1000).toFixed(1)}s (${THINKING_SETTINGS[mem.setting].label})`;
            break;
          }
          const detail = await res.text();
          if (status === 400 && settingRejected(detail) && mem.setting < THINKING_SETTINGS.length - 1) {
            mem.setting++;                      // step to the next spelling and try again
            continue;
          }
          if (status === 404) { mem.unsupported = true; note = "Not available to your key"; break; }
          if (status === 403) { note = "Key not accepted"; break; }
          if (status === 429) {
            if (isDailyLimit(detail)) { mem.dayBlockedUntil = nextDailyReset(); note = "Daily free allowance used up — skipped until it resets"; }
            else { mem.minuteCoolUntil = Date.now() + 60_000; note = "Busy: too many requests a minute just now"; }
            break;
          }
          if (status >= 500) { note = "Google's servers busy"; break; }
          const msg = (() => { try { return JSON.parse(detail)?.error?.message ?? detail; } catch { return detail; } })();
          note = `Refused (${status}): ${String(msg).replace(/\s+/g, " ").slice(0, 120)}`;
          break;
        } catch (e) {
          const err = e as Error;
          mem.slowUntil = Date.now() + SLOW_REST_MS;
          note = `Too slow: no answer within 15s — rested for 5 minutes (${err?.name || "error"})`;
          console.error("Diagnose: could not reach Google", model, err?.name, err?.message);
          break;
        }
      }
      const tag = /lite/i.test(model) ? "big daily allowance" : "small daily allowance, used last";
      return { model, status, note: `${note} — ${tag}` };
    }));
    // Time the backup models too, so a slow one can be spotted and reordered.
    const backups = (await Promise.all(BACKUPS.map(async (service) => {
      const list = [...new Set([...service.models, ...service.vision])];
      return await Promise.all(list.map(async (model) => {
        const started = Date.now();
        try {
          const res = await fetch(service.url, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${service.key}` },
            body: JSON.stringify({ model, messages: [{ role: "user", content: 'Reply with JSON only: {"ok":true}' }], temperature: 0 }),
            signal: AbortSignal.timeout(20_000),
          });
          const took = ((Date.now() - started) / 1000).toFixed(1);
          if (res.ok) return { model: `${service.name}: ${model}`, note: `Working in ${took}s` };
          const detail = await res.text();
          const msg = (() => { try { return JSON.parse(detail)?.error?.message ?? detail; } catch { return detail; } })();
          if (res.status === 404 || /no endpoints|deprecat|unavailable for free|does not exist/i.test(detail)) {
            DEAD_BACKUP.add(service.name + "|" + model);
          }
          return { model: `${service.name}: ${model}`, note: `Refused (${res.status}): ${String(msg).replace(/\s+/g, " ").slice(0, 100)}` };
        } catch (_e) {
          return { model: `${service.name}: ${model}`, note: "Too slow: no answer within 20s" };
        }
      }));
    }))).flat();

    return {
      models: results,
      backups,
      order: modelOrder(),
      backup: anyBackup() ? BACKUPS.map((b) => b.name).join(" + ") : null,
    };
  }

  return { error: "bad_request" };
}

Deno.serve(async (req) => {
  const asked = req.headers.get("Access-Control-Request-Headers");
  if (asked) CORS = { ...CORS, "Access-Control-Allow-Headers": asked };
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return reply({ error: "bad_request" }, 405);
  if (!GEMINI_KEY) return reply({ error: "not_configured" }, 500);

  // Only logged-in family members can use this.
  const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  const { data: { user } } = await admin.auth.getUser(token);
  if (!user) return reply({ error: "not_signed_in" }, 401);

  let body: any;
  try { body = await req.json(); } catch { return reply({ error: "bad_request" }, 400); }

  try {
    return reply(await handle(str(body?.task, 20), body));
  } catch (e) {
    const code = e instanceof AIError ? e.message : "unavailable";
    if (!(e instanceof AIError)) console.error(e);
    return reply({ error: code }, 200);
  }
});
