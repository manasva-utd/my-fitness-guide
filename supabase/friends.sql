-- My Fitness Guide: the Friends feature.
-- Paste this into Supabase → SQL Editor → New query and press Run. Safe to run again.
-- It ADDS one small table. Your existing profiles and days tables are not touched.
--
-- What it shares: one row per person holding their username, display name, and TODAY'S
-- calories and protein. Nothing else — no food names, no weight, no history.
-- Anyone logged into your app who knows a username can read that person's row,
-- so only share usernames with people you're happy to show your daily total to.

create table if not exists public.friend_totals (
  user_id      uuid primary key references auth.users(id) on delete cascade,
  username     text not null unique,
  display_name text not null default '',
  date         date not null,                 -- the day these numbers belong to
  kcal         integer not null default 0,
  protein      integer not null default 0,
  updated_at   timestamptz not null default now()
);

-- Usernames are matched without worrying about capital letters.
create unique index if not exists friend_totals_username_lower on public.friend_totals (lower(username));

alter table public.friend_totals enable row level security;

-- Everyone logged in can LOOK UP a row (that's the point of the feature)...
drop policy if exists "Logged-in users can read totals" on public.friend_totals;
create policy "Logged-in users can read totals" on public.friend_totals
  for select to authenticated
  using (true);

-- ...but can only write their own row, so nobody can fake someone else's numbers.
drop policy if exists "Write only your own total" on public.friend_totals;
create policy "Write only your own total" on public.friend_totals
  for insert to authenticated
  with check ((select auth.uid()) = user_id);

drop policy if exists "Update only your own total" on public.friend_totals;
create policy "Update only your own total" on public.friend_totals
  for update to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

drop policy if exists "Delete only your own total" on public.friend_totals;
create policy "Delete only your own total" on public.friend_totals
  for delete to authenticated
  using ((select auth.uid()) = user_id);
