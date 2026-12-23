# My Fitness Guide: family setup

This gets the app running for you, your mom and your dad, all free. It takes about 45 minutes, and you only do it once.

## What you're setting up

| Piece | What it does | Cost |
|---|---|---|
| **Supabase** | The online database and logins. Everyone's data is kept separate. | Free plan |
| **Google Gemini key** | Works out calories and protein from typed food, voice and photos, and writes the weekly tip | Free plan |
| **Netlify** | Puts the app online at a link you open on your phones | Free plan |
| **Google Apps Script** | Sends the Monday email from your Gmail | Free |

What's in this folder:

- `app/`: the app itself. This whole folder goes on Netlify.
- `supabase/setup.sql`: creates the database tables.
- `supabase/functions/ai/index.ts`: the food lookup and plan helper.
- `supabase/functions/weekly-summary/index.ts`: builds each person's weekly email.
- `google-apps-script/WeeklyEmail.gs`: sends those emails every Monday.

Keep a notes file open while you work. You'll copy five things into it: the Supabase project URL, the publishable key, the Gemini key, a weekly secret, and your Netlify link.

---

## Step 1. Create the Supabase project (5 min)

1. Go to **supabase.com**, sign up with GitHub or Google, and click **New project**.
2. Name it `family-fitness`. Choose a region close to your family, for example **Mumbai** or **Frankfurt**.
3. Set a database password and save it somewhere safe. The app itself doesn't need it.
4. Wait about two minutes while the project starts.

## Step 2. Create the database tables (2 min)

1. In Supabase, open **SQL Editor** from the left bar and click **New query**.
2. Open `supabase/setup.sql`, copy all of it, paste it in, and press **Run**.
3. You should see "Success. No rows returned".

This creates two tables, `profiles` and `days`. It also adds a rule that each person can only ever see their own rows.

## Step 3. Create the three logins (5 min)

1. Go to **Authentication → Users → Add user → Create new user**.
2. Enter your email and a password, tick **Auto Confirm User**, and create the user.
3. Do the same for your mom and dad, using their real emails, because the weekly summary goes there.
4. Go to **Authentication → Sign In / Providers → Email** and switch off **Allow new users to sign up**. Now only these three accounts can use the app, so strangers can't use up your free AI limit.

## Step 4. Get the free Gemini key (3 min)

1. Go to **aistudio.google.com**, sign in with Google, and click **Get API key → Create API key**.
2. Copy the key into your notes. Don't share it with anyone or put it in the app folder.

On the free plan, Google may use what you send it (food descriptions and photos) to improve its products. That's fine for meals, but don't photograph anything private.

## Step 5. Put the two functions on Supabase (10 min)

A "function" here is a small piece of code that runs on Supabase's computers instead of your phone. That's how your Gemini key stays hidden.

**First, add the secrets.** Go to **Edge Functions → Secrets** and add:

| Name | Value |
|---|---|
| `GEMINI_API_KEY` | your key from step 4 |
| `WEEKLY_SECRET` | a long random password you make up, e.g. from a password generator (30+ characters). Save it in your notes. |

**Then deploy the `ai` function:**

1. Go to **Edge Functions → Deploy a new function → Via Editor**.
2. Name it exactly `ai`.
3. Delete the sample code, then paste everything from `supabase/functions/ai/index.ts`.
4. Click **Deploy**. Leave JWT verification **on** for this one, so only logged-in family members can use it.

**Then deploy the `weekly-summary` function:**

1. Repeat the same steps with the name exactly `weekly-summary` and the code from `supabase/functions/weekly-summary/index.ts`.
2. After it deploys, open the function's **Details** or **Settings** and switch **off** "Verify JWT" (it may be labelled "Enforce JWT verification"). The Apps Script can't log in like a person, so this function checks your `WEEKLY_SECRET` instead.

If you're comfortable with the terminal, you can deploy both from the `family-fitness` folder instead:

```
npx supabase login
npx supabase link --project-ref YOUR-PROJECT-ID
npx supabase functions deploy ai
npx supabase functions deploy weekly-summary --no-verify-jwt
```

## Step 6. Connect the app to Supabase (2 min)

1. In Supabase, go to **Project Settings → API Keys**. Copy the **Project URL** (it looks like `https://abcd1234.supabase.co`) and the **Publishable key** (or the legacy **anon** key).
2. Open `app/config.js` in any text editor and replace the two placeholder values.

Both values are meant to be public. The database rules from step 2 are what keep data private.

## Step 7. Put the app online (5 min)

1. Go to **app.netlify.com**, sign up free, then open **app.netlify.com/drop**.
2. Drag the whole `app` folder onto the page. You get a link like `https://random-name-123.netlify.app`.
3. To get a nicer link, go to **Site configuration → Change site name**, for example `mittal-fitness`.
4. Open the link on your laptop and log in to check it works.

**Updating the app later:** go to your site's **Deploys** tab on Netlify and drag the `app` folder in again.

## Step 8. Turn on the Monday email (8 min)

1. Go to **script.google.com**, click **New project**, and name it `Fitness weekly email`.
2. Delete what's there and paste everything from `google-apps-script/WeeklyEmail.gs`.
3. Fill in the four values at the top: your Supabase URL with `/functions/v1/weekly-summary` on the end, the same `WEEKLY_SECRET`, your Netlify link, and the same publishable key you put in `config.js`.
4. Click the **gear icon (Project Settings)** and set the **time zone** to yours, for example `(GMT+03:00) Qatar`.
5. Choose `testSendToMeOnly` in the function menu at the top and click **Run**. Google will ask for permission to send email and connect to an external service. Click **Allow**. You'll get one test email per family member, all sent to you.
6. If the test emails look right, choose `createWeeklyTrigger` and click **Run** once.
7. Run `checkSetup` any time to see what's missing. It sends nothing and prints the answer in the Execution log at the bottom: your time zone, the address emails come from, whether the weekly trigger exists, and what Supabase says.

From then on, every Monday between 8 and 9 am, each person gets their own summary of Monday to Sunday, with an honest tip. The emails come from your Gmail. Free Gmail can send up to 100 emails a day from scripts, so three a week is nothing.

## Step 8b. Turn on the "Send my report now" button (5 min)

This button lets anyone in the family email themselves a report of the last 7 days straight away. It's handy for checking that email works.

1. In the same Apps Script project, click **Deploy → New deployment**.
2. Click the gear next to "Select type" and choose **Web app**.
3. Set **Execute as: Me** and **Who has access: Anyone**, then click **Deploy**. Allow the permissions if Google asks.
4. Copy the **Web app URL**. It ends in `/exec`.
5. Open `app/config.js` and paste that link as `EMAIL_SCRIPT_URL`.
6. Drag the `app` folder onto Netlify again.
7. In the app, go to **Body & targets → Account** and tap **Send my report now**.

"Anyone" only means the link can be reached. The script checks the person's login with Supabase first, and it only ever emails someone their own report.

**If you change the script code later**, go to **Deploy → Manage deployments → pencil icon → Version: New version → Deploy**. Otherwise the button keeps using the old code. The link stays the same.

---

## Step 8c. Turn on the daily reminders (10 min)

A good morning note at 7am and a good night note at 10:30pm, each with a short line to keep you going.
Each person turns them on from their own phone, so nobody gets them unless they want them.

**First, add the table.** In Supabase, open **SQL Editor -> New query**, paste all of `push.sql`, press **Run**. Once only.

**Then add three secrets.** Go to **Edge Functions -> Secrets** and add:

| Name | Value |
|---|---|
| `VAPID_PUBLIC_KEY` | the public key from `NOTIFICATION-KEYS.txt` |
| `VAPID_PRIVATE_JWK` | the private key JSON from that same file. Keep it secret. |
| `VAPID_SUBJECT` | `mailto:` plus your email, e.g. `mailto:you@gmail.com` |

These are your own notification keys. The public one is safe to publish; the private one proves the
reminders really come from you, so don't share it.

**Then deploy the function.** **Edge Functions -> Deploy a new function -> Via Editor**, name it exactly
`push`, paste `push-index.ts`, Deploy. Afterwards open its **Settings** and switch **off**
"Verify JWT", the same as `weekly-summary`.

**Then update the app.** In `app/config.js`, add this line (with a comma after the line above it):

```
  VAPID_PUBLIC_KEY: "YOUR-PUBLIC-KEY"
```

Replace `app/index.html` and `app/sw.js` too, then drag the folder onto Netlify.

**Then set the times.** In script.google.com, paste the updated `WeeklyEmail.gs`, then:
1. Run `testReminderNow` once. Anyone with reminders on gets one straight away.
2. Run `createReminderTriggers` once. That sets 7:00 am and 10:30 pm for good.

Google runs these within about 15 minutes of the time asked for, so expect roughly 6:45-7:15.
The times follow the script's time zone, so check **Project Settings -> Time zone** says Qatar.

**Finally, each person turns them on.** Open the app -> **Profile -> Daily reminders -> Off** to switch it
on, and allow notifications when the phone asks. There's a button to show what one looks like.

**iPhone:** this only works if the app was added to the Home Screen and opened from that icon
(iOS 16.4 or newer). It will not work in a Safari tab.
**Android and Samsung:** works once installed. If reminders stop arriving, check the phone's battery
settings aren't putting the app to sleep.

---

## Step 9. Install on phones

Do this on each phone. Log in with that person's own email and password.

**Android (use Chrome)**
1. Open your Netlify link in **Chrome** and log in.
2. Tap the **⋮ menu → Add to Home screen** (or **Install app**).
3. The app now opens full-screen from its own icon, like any other app.

**iPhone (must use Safari)**
1. Open your Netlify link in **Safari**. Chrome on iPhone can't install apps this way.
2. Log in, then tap the **Share button** (square with an arrow) → **Add to Home Screen** → **Add**.
3. If the app's mic button doesn't work on the iPhone, use the **mic key on the keyboard** instead. It types what you say into the food box, and it understands Hindi too.

**A real APK (optional, Android only)**
The home-screen version above already works like an app. If you still want an APK file:
1. Go to **pwabuilder.com**, paste your Netlify link, and click **Start**.
2. Choose **Package for stores → Android → Download**. That gives you a free APK.
3. Send it to the phone. Installing it needs the setting "Install unknown apps" allowed for your file manager or WhatsApp.

A real iPhone App Store app needs Apple's developer account, which costs $99 a year. On iPhone, Add to Home Screen is the free option.

---

## Using the app

- **Food:** Pick the meal, then do one of three things:
  - Type something like "2 roti and a katori of dal".
  - Tap the **mic** and say it.
  - Tap the **camera** and photograph the plate.

  Check the numbers, then tap **Add**. Foods you've eaten before show up as one-tap buttons.
- **Voice language:** In **Body & targets → Account**, choose English or Hindi for the mic.
- **Your name:** In **Body & targets → Account**, add your first name so the email greets you properly.
- **Share on WhatsApp:** In **Progress**, tap **Share last 7 days on WhatsApp** to send your week to the family group.

## Staying free

- **Gemini:** The free plan has a daily limit that resets at midnight Pacific time, which is 1 pm in Qatar. The limit depends on the model: the Flash-Lite models allow a few hundred requests a day, while the bigger Flash models allow only about 20. The `ai` function asks for Flash-Lite first for this reason. Your live limits are shown in AI Studio.
- **Which model you ask for decides your allowance.** Flash-Lite models give around 500 requests a day; the big Flash models give around 20. The `ai` function names the Flash-Lite models directly for that reason. To see what your key can use today, open the app and tap **Body & targets → Account → Check which AI models work**. To change the order, edit the `GEMINI_MODEL` secret; no redeploy needed.
- **If you still run out:** add a backup service in **Edge Functions → Secrets** with `FALLBACK_API_URL`, `FALLBACK_API_KEY` and `FALLBACK_MODEL`. Anything with an OpenAI-style API works, such as OpenRouter, Groq or Cerebras. The app only uses it when Google's limit is hit.
- **Supabase:** A free project is paused after about a week with nobody using it. Daily use keeps it awake. If it does pause, open supabase.com and click **Restore**.
- **Netlify and Apps Script:** This app stays far below their free limits.

## If something goes wrong

- **"Setup isn't finished" on the login screen:** `app/config.js` still has the placeholder values. See step 6, then drag the folder to Netlify again.
- **The email and password don't match:** Check the user exists in step 3 and has **Auto Confirm** ticked. You can reset a password under **Authentication → Users**.
- **Food lookup always asks you to type numbers:** Check the `GEMINI_API_KEY` secret and that the function is named exactly `ai`. **Edge Functions → ai → Logs** shows the real error.
- **The test email fails with 403:** The `WEEKLY_SECRET` in the script doesn't match the one in Supabase.
- **The test email fails with 401:** JWT verification is still on for `weekly-summary`. See step 5.
- **The app doesn't show a new version after updating:** Close it fully and open it again.
