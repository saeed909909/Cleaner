-- Crimson: private photo & reels app. Only the owner (admin) can add users.

create schema if not exists private;

-- Emails the admin has approved. Only the service role touches this table.
create table public.allowed_emails (
  email text primary key,
  username text not null unique,
  is_admin boolean not null default false,
  created_at timestamptz not null default now()
);
alter table public.allowed_emails enable row level security;


create table public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  username text not null unique check (username ~ '^[a-z0-9_.]{2,30}$'),
  display_name text,
  bio text,
  avatar_path text,
  is_admin boolean not null default false,
  created_at timestamptz not null default now()
);
alter table public.profiles enable row level security;

create table public.posts (
  id uuid primary key default gen_random_uuid(),
  author_id uuid not null references public.profiles(id) on delete cascade,
  kind text not null check (kind in ('image', 'reel')),
  media_path text not null,
  caption text check (char_length(caption) <= 2200),
  created_at timestamptz not null default now()
);
create index posts_kind_created_idx on public.posts (kind, created_at desc);
create index posts_author_idx on public.posts (author_id, created_at desc);
alter table public.posts enable row level security;

-- value: 1 = like, -1 = dislike. One reaction per user per post.
create table public.reactions (
  post_id uuid not null references public.posts(id) on delete cascade,
  user_id uuid not null references public.profiles(id) on delete cascade,
  value smallint not null check (value in (1, -1)),
  created_at timestamptz not null default now(),
  primary key (post_id, user_id)
);
create index reactions_user_idx on public.reactions (user_id);
alter table public.reactions enable row level security;

create table public.comments (
  id uuid primary key default gen_random_uuid(),
  post_id uuid not null references public.posts(id) on delete cascade,
  user_id uuid not null references public.profiles(id) on delete cascade,
  body text not null check (char_length(body) between 1 and 1000),
  created_at timestamptz not null default now()
);
create index comments_post_idx on public.comments (post_id, created_at);
create index comments_user_idx on public.comments (user_id);
alter table public.comments enable row level security;

-- Helpers -----------------------------------------------------------------
create or replace function private.is_admin() returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce((select is_admin from public.profiles where id = auth.uid()), false);
$$;
grant usage on schema private to authenticated;
grant execute on function private.is_admin() to authenticated;

-- Block any sign-up whose email the admin has not approved,
-- then create the profile from the approved row.
create or replace function private.guard_signup() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if not exists (select 1 from public.allowed_emails where email = lower(new.email)) then
    raise exception 'Sign-ups are closed. Ask the owner for an account.';
  end if;
  return new;
end $$;

create or replace function private.create_profile() returns trigger
language plpgsql security definer set search_path = '' as $$
declare a public.allowed_emails;
begin
  select * into a from public.allowed_emails where email = lower(new.email);
  insert into public.profiles (id, username, display_name, is_admin)
  values (new.id, a.username, a.username, a.is_admin);
  return new;
end $$;

create trigger guard_signup before insert on auth.users
  for each row execute function private.guard_signup();
create trigger create_profile after insert on auth.users
  for each row execute function private.create_profile();

-- Policies ----------------------------------------------------------------
create policy "members read profiles" on public.profiles
  for select to authenticated using (true);
create policy "update own profile" on public.profiles
  for update to authenticated using (id = (select auth.uid())) with check (id = (select auth.uid()));
revoke update on public.profiles from authenticated;
grant update (display_name, bio, avatar_path) on public.profiles to authenticated;

create policy "members read posts" on public.posts
  for select to authenticated using (true);
create policy "create own posts" on public.posts
  for insert to authenticated with check (author_id = (select auth.uid()));
create policy "edit own posts" on public.posts
  for update to authenticated using (author_id = (select auth.uid())) with check (author_id = (select auth.uid()));
create policy "delete own posts or admin" on public.posts
  for delete to authenticated using (author_id = (select auth.uid()) or (select private.is_admin()));

create policy "members read reactions" on public.reactions
  for select to authenticated using (true);
create policy "react as self" on public.reactions
  for insert to authenticated with check (user_id = (select auth.uid()));
create policy "change own reaction" on public.reactions
  for update to authenticated using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
create policy "remove own reaction" on public.reactions
  for delete to authenticated using (user_id = (select auth.uid()));

create policy "members read comments" on public.comments
  for select to authenticated using (true);
create policy "comment as self" on public.comments
  for insert to authenticated with check (user_id = (select auth.uid()));
create policy "delete own comment, on own post, or admin" on public.comments
  for delete to authenticated using (
    user_id = (select auth.uid())
    or (select private.is_admin())
    or exists (select 1 from public.posts p where p.id = post_id and p.author_id = (select auth.uid()))
  );

-- Feed view with counts and the viewer's own reaction.
create view public.post_feed with (security_invoker = true) as
select
  p.id, p.kind, p.media_path, p.caption, p.created_at, p.author_id,
  pr.username, pr.display_name, pr.avatar_path,
  (select count(*) from public.reactions r where r.post_id = p.id and r.value = 1)  as like_count,
  (select count(*) from public.reactions r where r.post_id = p.id and r.value = -1) as dislike_count,
  (select count(*) from public.comments c where c.post_id = p.id)                   as comment_count,
  (select r.value from public.reactions r where r.post_id = p.id and r.user_id = auth.uid()) as my_reaction
from public.posts p
join public.profiles pr on pr.id = p.author_id;
revoke all on public.post_feed from anon;
grant select on public.post_feed to authenticated;

-- Storage: private bucket, files under <user id>/...
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('media', 'media', false, 52428800, array['image/*', 'video/*']);

create policy "members view media" on storage.objects
  for select to authenticated using (bucket_id = 'media');
create policy "upload to own folder" on storage.objects
  for insert to authenticated with check (
    bucket_id = 'media' and (storage.foldername(name))[1] = (select auth.uid())::text
  );
create policy "delete own media or admin" on storage.objects
  for delete to authenticated using (
    bucket_id = 'media' and ((storage.foldername(name))[1] = (select auth.uid())::text or (select private.is_admin()))
  );

-- Hash of the one-time owner setup code. RLS on with no policies: only the service role can read it.
-- (The real hash was inserted directly in the database and is not stored in git.)
create table public.app_setup (id int primary key default 1 check (id = 1), code_sha256 text not null);
alter table public.app_setup enable row level security;
revoke all on public.app_setup from anon, authenticated;
