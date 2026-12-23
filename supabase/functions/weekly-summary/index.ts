// My Fitness Guide: "weekly-summary" function.
// Called once a week by the Google Apps Script in google-apps-script/WeeklyEmail.gs.
// For each family member it adds up their last 7 days (Monday to Sunday in their own time zone),
// asks Gemini for an honest tip, and hands back a ready-to-send email. Each person only gets their own.
//
// Secrets it needs (Supabase → Edge Functions → Secrets):
//   GEMINI_API_KEY   same key as the "ai" function
//   WEEKLY_SECRET    a long random password; the Apps Script sends the same one
// Turn OFF "Verify JWT" for this function. The WEEKLY_SECRET check below protects it instead.

import { createClient } from "npm:@supabase/supabase-js@2";

const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const GEMINI_KEY = Deno.env.get("GEMINI_API_KEY") ?? "";
const MODELS = (Deno.env.get("GEMINI_MODEL") || "gemini-flash-lite-latest,gemini-2.5-flash-lite,gemini-flash-latest")
  .split(",").map((m) => m.trim()).filter(Boolean);

/* ---------- dates ---------- */
const localToday = (tz: string) => {
  try { return new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(new Date()); }
  catch { return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Qatar" }).format(new Date()); }
};
const addDays = (iso: string, days: number) => {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
};
const pretty = (iso: string) => {
  const [y, m, d] = iso.split("-").map(Number);
  return new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", timeZone: "UTC" }).format(new Date(Date.UTC(y, m - 1, d)));
};
const fmt = (x: number) => Math.round(x).toLocaleString("en-IN");

/* ---------- numbers for one week ---------- */
function dayTotals(data: any, settings: any) {
  let kcal = 0, protein = 0;
  for (const f of data?.foods ?? []) {
    kcal += (Number(f.kcal) || 0) * (f.qty || 1);
    protein += (Number(f.protein) || 0) * (f.qty || 1);
  }
  const workouts = Array.isArray(data?.workouts) ? data.workouts : [];
  return {
    logged: (data?.foods ?? []).length > 0,
    kcal, protein,
    water: Number(data?.waterMl) || 0,
    workouts,
    burned: workouts.reduce((a: number, w: any) => a + (Number(w.kcal) || 0), 0),
    kcalTarget: Number(data?.targetKcal) || Number(settings.targetKcal) || 1800,
    proteinTarget: Number(data?.proteinG) || Number(settings.proteinG) || 120,
    waterTarget: Number(data?.waterTarget) || Number(settings.waterMl) || 3000,
    weight: Number(data?.weightKg) || null,
  };
}

function weekStats(rows: any[], start: string, end: string, settings: any) {
  const inRange = rows.filter((r) => r.date >= start && r.date <= end).sort((a, b) => a.date.localeCompare(b.date));
  const days = inRange.map((r) => ({ date: r.date, ...dayTotals(r.data, settings) }));
  const logged = days.filter((d) => d.logged);
  const avg = (arr: any[], f: string) => arr.length ? arr.reduce((a, d) => a + d[f], 0) / arr.length : 0;
  const waterDays = days.filter((d) => d.water > 0);
  const weights = days.filter((d) => d.weight);
  const allWorkouts = days.flatMap((d) => d.workouts);
  const types: Record<string, number> = {};
  allWorkouts.forEach((w: any) => { types[w.type] = (types[w.type] || 0) + 1; });
  return {
    daysLogged: logged.length,
    avgKcal: Math.round(avg(logged, "kcal")),
    kcalTarget: Number(settings.targetKcal) || 1800,
    daysUnderCalorieTarget: logged.filter((d) => d.kcal <= d.kcalTarget).length,
    avgProteinG: Math.round(avg(logged, "protein")),
    proteinTargetG: Number(settings.proteinG) || 120,
    daysProteinTargetHit: logged.filter((d) => d.protein >= d.proteinTarget).length,
    avgWaterMl: Math.round(avg(waterDays, "water")),
    waterTargetMl: Number(settings.waterMl) || 3000,
    daysWaterTargetHit: days.filter((d) => d.water >= d.waterTarget).length,
    workouts: allWorkouts.length,
    workoutTypes: types,
    workoutKcal: Math.round(allWorkouts.reduce((a: number, w: any) => a + (Number(w.kcal) || 0), 0)),
    totalCalorieDeficit: Math.round(logged.reduce((a, d) => a + (d.kcalTarget - d.kcal), 0)),
    weightStartKg: weights.length ? weights[0].weight : null,
    weightEndKg: weights.length ? weights[weights.length - 1].weight : null,
  };
}

/* ---------- the tip ---------- */
async function geminiTip(name: string, stats: any, lastWeek: any) {
  const prompt = `You are a friendly, honest fitness coach writing to ${name || "a family member"} about their past week. Use plain, simple English, like talking to someone in your own family. They eat a high-protein Indian diet that is mostly vegetarian.
This week's numbers: ${JSON.stringify(stats)}
Last week's numbers, for comparison: ${JSON.stringify(lastWeek)}
Write:
1. "verdict": one sentence on how the week went overall. Be honest: if it was a weak week, say so kindly.
2. "wellDone": one sentence on something they did well, using a real number.
3. "tips": 2 or 3 short, practical tips to do better next week, each tied to one of their numbers. Suggest Indian vegetarian foods for food tips. If they logged food on fewer than 4 days, the first tip must be about logging more days.
Never suggest eating below 1,200 kcal a day or losing more than 1 kg a week. No medical advice.
Reply with JSON only: {"verdict": string, "wellDone": string, "tips": [string]}`;
  for (const model of MODELS) {
    const generationConfig: any = { responseMimeType: "application/json", temperature: 0.5 };
    if (model.startsWith("gemini-2.5")) generationConfig.thinkingConfig = { thinkingBudget: 0 };
    try {
      let res: Response | null = null;
      for (let attempt = 1; attempt <= 3; attempt++) {           // 503 "busy" clears up on its own
        if (attempt > 1) await new Promise((r) => setTimeout(r, 800 * attempt + Math.random() * 400));
        res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-goog-api-key": GEMINI_KEY },
          body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: prompt }] }], generationConfig }),
          signal: AbortSignal.timeout(30_000),
        });
        if (res.status < 500) break;
        console.warn("Gemini busy", model, res.status, "attempt", attempt);
      }
      if (!res || !res.ok) { console.error("Gemini", model, res?.status, res ? await res.text() : "no answer"); continue; }
      const out = await res.json();
      const text = (out?.candidates?.[0]?.content?.parts ?? []).map((p: any) => p.text ?? "").join("");
      const j = JSON.parse(text.replace(/```json|```/g, "").trim());
      const tips = (Array.isArray(j.tips) ? j.tips : []).map((t: any) => String(t)).filter(Boolean).slice(0, 3);
      if (j.verdict && tips.length) return { verdict: String(j.verdict), wellDone: String(j.wellDone || ""), tips };
    } catch (e) { console.error("Tip failed", model, e); }
  }
  return null;
}

// Used if Gemini is unavailable, so the email still goes out with useful advice.
function ruleTip(s: any) {
  const tips: string[] = [];
  if (s.daysLogged < 4) tips.push(`You logged food on ${s.daysLogged} of 7 days. Aim for at least 5 next week, because the numbers only help when they're complete.`);
  if (s.daysLogged && s.avgProteinG < s.proteinTargetG) tips.push(`Protein averaged ${s.avgProteinG} g against a ${s.proteinTargetG} g target. Add one of these daily: 150 g hung curd, 100 g paneer, or a katori of soya chunk curry.`);
  if (s.avgWaterMl < s.waterTargetMl) tips.push(`Water averaged ${fmt(s.avgWaterMl)} ml. Keep a 1 litre bottle nearby and finish it twice before evening.`);
  if (s.workouts < 3) tips.push(`You did ${s.workouts} workout${s.workouts === 1 ? "" : "s"}. Put 3 sessions in your calendar for next week, even 30-minute ones.`);
  if (s.daysLogged && s.avgKcal > s.kcalTarget) tips.push(`Calories averaged ${fmt(s.avgKcal)}, above your ${fmt(s.kcalTarget)} target. Look at snacks and oil or ghee first, since they add up quietly.`);
  if (!tips.length) tips.push("Keep doing exactly what you did this week. Consistency is what moves the scale.");
  const good = s.daysProteinTargetHit >= 4 ? `You hit your protein target on ${s.daysProteinTargetHit} days.`
    : s.workouts >= 3 ? `You fitted in ${s.workouts} workouts.`
    : s.daysLogged >= 5 ? `You logged food on ${s.daysLogged} days.` : "You showed up and started tracking, which is the hardest part.";
  return { verdict: s.daysLogged >= 5 && s.workouts >= 3 ? "A solid, consistent week." : "A week with room to tighten things up.", wellDone: good, tips: tips.slice(0, 3) };
}

/* ---------- the email ---------- */
const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));

function buildEmail(name: string, start: string, end: string, s: any, tip: any, appUrl: string) {
  const hi = name ? `Hi ${name},` : "Hi,";
  const range = `${pretty(start)} to ${pretty(end)}`;
  const deficitWord = s.totalCalorieDeficit >= 0 ? "under" : "over";
  const weightLine = s.weightStartKg && s.weightEndKg && s.weightStartKg !== s.weightEndKg
    ? `${s.weightStartKg} kg to ${s.weightEndKg} kg (${s.weightEndKg < s.weightStartKg ? "down" : "up"} ${Math.abs(s.weightEndKg - s.weightStartKg).toFixed(1)} kg)`
    : s.weightEndKg ? `${s.weightEndKg} kg` : "No weigh-ins";
  const rows: [string, string][] = [
    ["Days you logged food", `${s.daysLogged} of 7`],
    ["Average calories", s.daysLogged ? `${fmt(s.avgKcal)} kcal a day (target ${fmt(s.kcalTarget)})` : "Not logged"],
    ["Calorie deficit", s.daysLogged ? `${fmt(Math.abs(s.totalCalorieDeficit))} kcal ${deficitWord} target for the week` : "Not logged"],
    ["Average protein", s.daysLogged ? `${s.avgProteinG} g a day (target ${s.proteinTargetG} g), hit on ${s.daysProteinTargetHit} days` : "Not logged"],
    ["Average water", s.avgWaterMl ? `${fmt(s.avgWaterMl)} ml a day (target ${fmt(s.waterTargetMl)} ml)` : "Not logged"],
    ["Workouts", s.workouts ? `${s.workouts}, burning ${fmt(s.workoutKcal)} kcal` : "None logged"],
    ["Weight", weightLine],
  ];
  const subject = s.daysLogged
    ? `Your week: ${s.daysLogged} day${s.daysLogged === 1 ? "" : "s"} logged, ${fmt(s.avgKcal)} kcal and ${s.avgProteinG} g protein a day`
    : "Your week: nothing logged yet";

  const html = `<!doctype html><html><body style="margin:0;background:#EDF0EB;font-family:Segoe UI,Helvetica,Arial,sans-serif;color:#1D2724">
<div style="max-width:560px;margin:0 auto;padding:24px 16px">
  <p style="font-size:14px;color:#5D6A65;margin:0 0 4px">My Fitness Guide, ${esc(range)}</p>
  <h1 style="font-size:24px;margin:0 0 16px">${esc(hi)}</h1>
  <p style="font-size:17px;line-height:1.5;margin:0 0 20px">${esc(tip.verdict)}</p>
  <table role="presentation" style="width:100%;border-collapse:collapse;background:#fff;border-radius:12px;overflow:hidden">
    ${rows.map(([k, v]) => `<tr><td style="padding:10px 14px;border-bottom:1px solid #D4DAD3;color:#5D6A65;font-size:14px">${esc(k)}</td><td style="padding:10px 14px;border-bottom:1px solid #D4DAD3;font-size:15px;font-weight:600;text-align:right">${esc(v)}</td></tr>`).join("")}
  </table>
  ${tip.wellDone ? `<h2 style="font-size:17px;margin:24px 0 6px">What went well</h2><p style="font-size:15px;line-height:1.5;margin:0">${esc(tip.wellDone)}</p>` : ""}
  <h2 style="font-size:17px;margin:20px 0 6px">What to do better next week</h2>
  <ul style="font-size:15px;line-height:1.5;margin:0;padding-left:20px">${tip.tips.map((t: string) => `<li style="margin-bottom:6px">${esc(t)}</li>`).join("")}</ul>
  ${appUrl ? `<p style="margin:24px 0 0"><a href="${esc(appUrl)}" style="display:inline-block;background:#1D2724;color:#EDF0EB;text-decoration:none;padding:10px 16px;border-radius:10px;font-weight:600">Open the app</a></p>` : ""}
  <p style="font-size:12px;color:#5D6A65;margin:24px 0 0">Calories and protein are estimates. Talk to a doctor before big diet changes.</p>
</div></body></html>`;

  const text = [hi, "", tip.verdict, "", ...rows.map(([k, v]) => `${k}: ${v}`), "",
    tip.wellDone ? `What went well: ${tip.wellDone}` : "", "", "What to do better next week:",
    ...tip.tips.map((t: string) => `- ${t}`), appUrl ? `\nOpen the app: ${appUrl}` : ""].join("\n");
  return { subject, html, text };
}

/* ---------- main ---------- */
Deno.serve(async (req) => {
  const secret = Deno.env.get("WEEKLY_SECRET") ?? "";
  if (!secret || req.headers.get("x-weekly-secret") !== secret) return reply({ error: "forbidden" }, 403);

  let options: any = {};
  try { options = await req.json(); } catch { /* no body is fine */ }
  const appUrl = String(options.appUrl || "");
  const onlyUserId = options.userId ? String(options.userId) : null;   // "send my report now" asks for one person
  const includeToday = options.includeToday === true;                  // ...and counts the 7 days up to today

  const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  const { data: userList, error: usersError } = await admin.auth.admin.listUsers({ perPage: 100 });
  if (usersError) return reply({ error: usersError.message }, 500);
  const { data: profiles } = await admin.from("profiles").select("user_id, settings");
  const settingsFor = new Map((profiles ?? []).map((p: any) => [p.user_id, p.settings ?? {}]));

  const emails = [];
  for (const user of userList.users) {
    if (!user.email) continue;
    if (onlyUserId && user.id !== onlyUserId) continue;
    const settings: any = settingsFor.get(user.id) ?? {};
    const tz = settings.timezone || "Asia/Qatar";
    const end = includeToday ? localToday(tz) : addDays(localToday(tz), -1); // weekly: up to yesterday, in their time zone
    const start = addDays(end, -6);                   // 7 days
    const prevStart = addDays(start, -7), prevEnd = addDays(start, -1);

    const { data: rows, error } = await admin.from("days").select("date, data")
      .eq("user_id", user.id).gte("date", prevStart).lte("date", end);
    if (error) { console.error(user.email, error); continue; }

    const stats = weekStats(rows ?? [], start, end, settings);
    const lastWeek = weekStats(rows ?? [], prevStart, prevEnd, settings);
    const name = String(settings.name || "");
    const tip = (GEMINI_KEY && (stats.daysLogged || stats.workouts)) ? (await geminiTip(name, stats, lastWeek)) ?? ruleTip(stats) : ruleTip(stats);
    emails.push({ to: user.email, ...buildEmail(name, start, end, stats, tip, appUrl) });
  }
  return reply({ emails });
});
