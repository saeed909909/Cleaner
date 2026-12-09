-- Bots: owner-controlled AI members that post, react and comment.

alter table public.profiles add column is_bot boolean not null default false;

create table public.bots (
  id uuid primary key references public.profiles(id) on delete cascade,
  persona text not null,                       -- who he is and how he talks
  interests text[] not null default '{}',
  language text not null default 'English',
  friendliness int not null default 70 check (friendliness between 0 and 100),
  like_bias int not null default 60 check (like_bias between 0 and 100),
  dislike_bias int not null default 15 check (dislike_bias between 0 and 100),
  chattiness int not null default 40 check (chattiness between 0 and 100),
  posts_per_day numeric not null default 2 check (posts_per_day between 0 and 48),
  reel_share int not null default 30 check (reel_share between 0 and 100),
  active_from int not null default 9 check (active_from between 0 and 23),
  active_to int not null default 23 check (active_to between 0 and 24),
  timezone text not null default 'Asia/Riyadh',
  enabled boolean not null default true,
  next_post_at timestamptz not null default now(),
  last_engage_at timestamptz not null default now(),
  created_at timestamptz not null default now()
);
alter table public.bots enable row level security;
create policy "owner reads bots" on public.bots for select to authenticated using ((select private.is_admin()));

create table public.bot_seen (
  bot_id uuid not null references public.bots(id) on delete cascade,
  post_id uuid not null references public.posts(id) on delete cascade,
  primary key (bot_id, post_id)
);
create index bot_seen_post_idx on public.bot_seen (post_id);
alter table public.bot_seen enable row level security;

-- Stock media already used, so bots never repost the same photo/video.
create table public.bot_media_used (source text primary key, used_at timestamptz not null default now());
alter table public.bot_media_used enable row level security;

create table public.bot_log (
  id bigserial primary key,
  bot_id uuid references public.bots(id) on delete cascade,
  action text not null,
  detail text,
  created_at timestamptz not null default now()
);
create index bot_log_bot_idx on public.bot_log (bot_id, created_at desc);
alter table public.bot_log enable row level security;
create policy "owner reads bot log" on public.bot_log for select to authenticated using ((select private.is_admin()));

create table public.bot_settings (
  id int primary key default 1 check (id = 1),
  model text not null default 'claude-opus-5-5',
  paused boolean not null default false
);
insert into public.bot_settings default values;
alter table public.bot_settings enable row level security;
create policy "owner reads bot settings" on public.bot_settings for select to authenticated using ((select private.is_admin()));

-- Secret the scheduler sends to the bots function. No policies: server only.
create table public.bot_secret (id int primary key default 1 check (id = 1), value text not null);
alter table public.bot_secret enable row level security;
revoke all on public.bot_secret from anon, authenticated;
insert into public.bot_secret (value) values (encode(extensions.gen_random_bytes(24), 'hex'));

-- Feed view now says whether the author is a bot.
create or replace view public.post_feed with (security_invoker = true) as
select
  p.id, p.kind, p.media_path, p.caption, p.created_at, p.author_id,
  pr.username, pr.display_name, pr.avatar_path,
  (select count(*) from public.reactions r where r.post_id = p.id and r.value = 1)  as like_count,
  (select count(*) from public.reactions r where r.post_id = p.id and r.value = -1) as dislike_count,
  (select count(*) from public.comments c where c.post_id = p.id)                   as comment_count,
  (select r.value from public.reactions r where r.post_id = p.id and r.user_id = auth.uid()) as my_reaction,
  pr.is_bot
from public.posts p
join public.profiles pr on pr.id = p.author_id;

-- Scheduler: wake the bots every 5 minutes.
create extension if not exists pg_cron;
create extension if not exists pg_net;
select cron.schedule('bots-tick', '*/5 * * * *', $$
  select net.http_post(
    url := 'https://trcjaxxgwcfcxvbovlti.supabase.co/functions/v1/bots',
    headers := jsonb_build_object('Content-Type', 'application/json',
                                  'x-bot-secret', (select value from public.bot_secret where id = 1)),
    body := '{"action":"tick"}'::jsonb,
    timeout_milliseconds := 150000
  );
$$);
