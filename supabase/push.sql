-- My Fitness Guide: daily reminder notifications.
-- Paste this into Supabase → SQL Editor → New query and press Run. Safe to run again.
-- It ADDS one small table. Your other tables are not touched.
--
-- One row per phone. A person who uses the app on two phones gets two rows, which is right:
-- each phone is notified separately.

create table if not exists public.push_subscriptions (
  endpoint   text primary key,                -- the address the phone's push service gave us
  user_id    uuid not null references auth.users(id) on delete cascade,
  p256dh     text,                            -- kept for later; not needed for these reminders
  auth       text,
  label      text default '',                 -- e.g. "Chrome on Android", just to recognise it
  created_at timestamptz not null default now()
);

create index if not exists push_subscriptions_user on public.push_subscriptions (user_id);

alter table public.push_subscriptions enable row level security;

-- Each person manages only their own phones. The reminder sender uses the service key,
-- which bypasses these rules, so it can read every row.
drop policy if exists "Own push subscriptions" on public.push_subscriptions;
create policy "Own push subscriptions" on public.push_subscriptions
  for all to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);
