# My Fitness Guide

An AI calorie and fitness tracker for Indian vegetarian households. A progressive web app that my family uses daily to log meals, water, protein and workouts.

## Features

- **Natural language food logging.** Type, speak or photograph a meal and get calories and protein back. A built-in table of about 80 Indian staples answers common foods instantly and offline; Gemini handles the rest.
- **Personalised targets.** Daily goals from height, weight, age and activity level (Mifflin-St Jeor), BMI against both WHO and South Asian cut-offs, and an ideal weight range.
- **Workout plan and logging.** A weekly strength, HIIT and cardio plan, with calories burned entered from an Apple Watch.
- **Multi-user, private by default.** Per-person data isolation with Postgres row-level security, a weekly email summary with a performance tip, and optional friend sharing limited to daily calories and protein.
- **Installable.** Add to the home screen on iOS and Android; works offline.

## Stack

Vanilla JavaScript PWA, Supabase (Postgres, Auth, Deno edge functions), Gemini API with an OpenAI-compatible fallback, Netlify, Google Apps Script for scheduled email.

## Reliability notes

Free-tier AI endpoints fail often at peak hours, so the `ai` edge function uses model rotation, request hedging, exponential backoff with jitter and cross-provider failover. The bigger fix was removing the dependency for everyday foods: the local food table answers most entries without any API call.

## Layout

```
app/                     the PWA (index.html, service worker, manifest, icons)
supabase/functions/      ai, weekly-summary and push edge functions
supabase/*.sql           friends and push-subscription tables
google-apps-script/      weekly email and reminder triggers
SETUP.md                 step by step setup
```

## Setup

See [SETUP.md](SETUP.md). Copy `app/config.example.js` to `app/config.js` and add your own Supabase URL and publishable key.

## License

MIT
