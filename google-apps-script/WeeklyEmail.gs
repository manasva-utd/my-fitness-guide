/**
 * My Fitness Guide: weekly emails.
 * Runs in your own Google account (script.google.com), for free, and sends each family member
 * their own summary from your Gmail every Monday morning.
 *
 * Fill in the three values below, then follow SETUP.md step 8.
 */

// 1. Your Supabase project link, with /functions/v1/weekly-summary on the end.
const SUMMARY_URL = 'https://YOUR-PROJECT-ID.supabase.co/functions/v1/weekly-summary';

// 2. The same WEEKLY_SECRET you saved in Supabase → Edge Functions → Secrets.
const WEEKLY_SECRET = 'PASTE-THE-SAME-LONG-RANDOM-SECRET';

// 3. The link to your app, so the email has an "Open the app" button.
const APP_URL = 'https://YOUR-SITE.netlify.app';

// 4. For the "Send my report now" button: the same publishable (or anon) key that's in the app's config.js.
const SUPABASE_ANON_KEY = 'YOUR-ANON-OR-PUBLISHABLE-KEY';

function fetchSummaries_(extra) {
  const res = UrlFetchApp.fetch(SUMMARY_URL, {
    method: 'post',
    contentType: 'application/json',
    headers: { 'x-weekly-secret': WEEKLY_SECRET },
    payload: JSON.stringify(Object.assign({ appUrl: APP_URL }, extra || {})),
    muteHttpExceptions: true,
  });
  if (res.getResponseCode() !== 200) {
    throw new Error('Summary failed (' + res.getResponseCode() + '): ' + res.getContentText());
  }
  return JSON.parse(res.getContentText()).emails || [];
}

/** The real thing: each person gets their own email. The weekly trigger runs this. */
function sendWeeklyEmails() {
  const emails = fetchSummaries_();
  emails.forEach(function (e) {
    MailApp.sendEmail({ to: e.to, subject: e.subject, htmlBody: e.html, body: e.text, name: 'My Fitness Guide' });
  });
  console.log('Sent ' + emails.length + ' weekly emails.');
}

/** Try this first. Sends everyone's email to YOU only, so you can check how they look. */
function testSendToMeOnly() {
  const me = Session.getActiveUser().getEmail();
  const emails = fetchSummaries_();
  emails.forEach(function (e) {
    MailApp.sendEmail({ to: me, subject: '[Test for ' + e.to + '] ' + e.subject, htmlBody: e.html, body: e.text, name: 'My Fitness Guide' });
  });
  console.log('Sent ' + emails.length + ' test emails to ' + me);
}

/** Run once. Sets the weekly email for every Monday between 8 and 9 am (in this script's time zone). */
function createWeeklyTrigger() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'sendWeeklyEmails') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('sendWeeklyEmails').timeBased().onWeekDay(ScriptApp.WeekDay.MONDAY).atHour(8).create();
  console.log('Weekly email is set for Mondays at 8 am.');
}

/* ===================== Daily reminders (7am and 10:30pm) ===================== */

/** Tells Supabase to send a reminder to every phone that asked for them. */
function sendReminders_() {
  const url = SUMMARY_URL.replace('/weekly-summary', '/push');
  const res = UrlFetchApp.fetch(url, {
    method: 'post',
    contentType: 'application/json',
    headers: { 'x-weekly-secret': WEEKLY_SECRET },
    payload: JSON.stringify({}),
    muteHttpExceptions: true,
  });
  if (res.getResponseCode() !== 200) {
    throw new Error('Reminder failed (' + res.getResponseCode() + '): ' + res.getContentText());
  }
  console.log('Reminders: ' + res.getContentText());
}

/** The morning trigger runs this. */
function sendMorningReminder() { sendReminders_(); }

/** The evening trigger runs this. */
function sendEveningReminder() { sendReminders_(); }

/** Try this first: sends a reminder right now, so you can check it arrives. */
function testReminderNow() { sendReminders_(); }

/**
 * Run once. Sets the two daily reminders, in this script's time zone.
 * Google runs them within about 15 minutes of the time asked for.
 */
function createReminderTriggers() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    var fn = t.getHandlerFunction();
    if (fn === 'sendMorningReminder' || fn === 'sendEveningReminder') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('sendMorningReminder').timeBased().atHour(7).nearMinute(0).everyDays(1).create();
  ScriptApp.newTrigger('sendEveningReminder').timeBased().atHour(22).nearMinute(30).everyDays(1).create();
  console.log('Reminders set for about 7:00 am and 10:30 pm, ' + Session.getScriptTimeZone() + '.');
}

/**
 * "Send my report now" button in the app.
 * Deploy this script as a Web app (SETUP.md step 8b). The app sends the person's login token;
 * this checks it with Supabase, so only a logged-in family member can get their own report.
 */
function doPost(e) {
  const out = function (obj) {
    return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
  };
  try {
    const body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    if (!body.token) return out({ ok: false, error: 'not_signed_in' });

    // 1. Who is asking? Ask Supabase to check the login token.
    const base = SUMMARY_URL.split('/functions/')[0];
    const who = UrlFetchApp.fetch(base + '/auth/v1/user', {
      headers: { apikey: SUPABASE_ANON_KEY, Authorization: 'Bearer ' + body.token },
      muteHttpExceptions: true,
    });
    if (who.getResponseCode() !== 200) return out({ ok: false, error: 'not_signed_in' });
    const user = JSON.parse(who.getContentText());
    if (!user.id || !user.email) return out({ ok: false, error: 'not_signed_in' });

    // 2. One report per person every 2 minutes, so a double tap doesn't send two.
    const cache = CacheService.getScriptCache();
    if (cache.get('sent-' + user.id)) return out({ ok: false, error: 'too_soon' });

    // 3. Build just this person's report (last 7 days up to today) and email it to them.
    const emails = fetchSummaries_({ userId: user.id, includeToday: true });
    if (!emails.length) return out({ ok: false, error: 'no_report' });
    const m = emails[0];
    MailApp.sendEmail({ to: user.email, subject: m.subject, htmlBody: m.html, body: m.text, name: 'My Fitness Guide' });
    cache.put('sent-' + user.id, '1', 120);
    return out({ ok: true, to: user.email });
  } catch (err) {
    console.error(err);
    return out({ ok: false, error: 'failed', detail: String(err).slice(0, 200) });
  }
}
