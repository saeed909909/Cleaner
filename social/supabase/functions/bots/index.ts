// Crimson bots: owner-controlled AI members.
//   Studio actions (owner only, signed in): settings, draft, create, update, delete, run
//   Scheduler action: tick (sent every 5 minutes by pg_cron with the x-bot-secret header)
import { createClient } from "npm:@supabase/supabase-js@2";
import Anthropic from "npm:@anthropic-ai/sdk";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false },
});

const MODELS = ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"];
const FALLBACK_OK = new Set(["claude-opus-5-5", "claude-sonnet-5-5"]);

// deno-lint-ignore no-explicit-any
type Any = any;
type Bot = {
  id: string; persona: string; interests: string[]; language: string;
  friendliness: number; like_bias: number; dislike_bias: number; chattiness: number;
  posts_per_day: number; reel_share: number; active_from: number; active_to: number; timezone: string;
  enabled: boolean; next_post_at: string; last_engage_at: string;
  profiles: { username: string; display_name: string | null; bio: string | null };
};

const uname = (x: Any) => (Array.isArray(x) ? x[0] : x)?.username;
const rand = (a: number, b: number) => a + Math.random() * (b - a);
const clamp = (x: number, a = 0, b = 1) => Math.max(a, Math.min(b, x));
const shuffle = <T>(a: T[]) => { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };

async function log(bot_id: string | null, action: string, detail: string) {
  await db.from("bot_log").insert({ bot_id, action, detail: detail.slice(0, 500) });
}

// ---------- Claude ----------
let _claude: Anthropic | null = null;
function claude() {
  if (!Deno.env.get("ANTHROPIC_API_KEY")) throw new Error("ANTHROPIC_API_KEY is not set in Supabase Edge Function secrets.");
  return (_claude ??= new Anthropic());
}

// One request that must answer with a JSON object.
async function ask(model: string, system: string, content: Any, maxTokens = 2000): Promise<Any> {
  const params: Any = {
    model, max_tokens: maxTokens, system,
    messages: [{ role: "user", content }],
    output_config: { effort: "low" },
  };
  const res: Any = FALLBACK_OK.has(model)
    ? await claude().beta.messages.create({ ...params, betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" })
    : await claude().messages.create(params);
  if (res.stop_reason === "refusal") throw new Error("Claude declined this request.");
  const text = res.content.filter((b: Any) => b.type === "text").map((b: Any) => b.text).join("");
  const s = text.indexOf("{"), e = text.lastIndexOf("}");
  if (s < 0 || e < s) throw new Error("No JSON in reply: " + text.slice(0, 120));
  return JSON.parse(text.slice(s, e + 1));
}

const HARD_RULES = `Hard rules, always:
- You are a man. Never mention, describe, compliment or ask about women or girls, and never write about them.
- Nothing sexual, hateful, or insulting toward people. If you dislike something, criticise the content, not the person.
- Stay in character as a regular member of the app.`;

function personaSystem(bot: Bot) {
  const p = bot.profiles;
  return `You are role-playing @${p.username} (${p.display_name || p.username}), a man who is a member of a small private photo and video sharing app.
Who you are: ${bot.persona}
Your interests: ${bot.interests.join(", ")}.
Language: write in ${bot.language}.
Tone: friendliness ${bot.friendliness}/100 (0 = blunt and grumpy, 100 = very warm and supportive).
Write like a real person on social media: short, casual and natural. An emoji or a bit of slang now and then is fine. No hashtag spam. Vary your wording.
${HARD_RULES}
Reply with JSON only.`;
}

// Strict screen: true if any woman or girl may appear. Unsure counts as true.
async function hasFemale(model: string, urls: string[]): Promise<boolean> {
  try {
    const content = [
      ...urls.map((url) => ({ type: "image", source: { type: "url", url } })),
      { type: "text", text: `Look carefully at ${urls.length > 1 ? "these frames from one video" : "this image"}. Does any woman or girl appear anywhere (any female person, even partly visible, small, in the background, in a reflection, on a poster or screen, or as a drawing or statue)? If you are not completely sure, answer true. Reply with JSON only: {"female": true or false}` },
    ];
    const r = await ask(model, "You are a strict image screener.", content, 300);
    return r.female !== false;
  } catch {
    return true;
  }
}

// ---------- stock media (Pexels) ----------
type Media = { bytes: Uint8Array; type: string; ext: string; source: string };

async function pexels(path: string) {
  const key = Deno.env.get("PEXELS_API_KEY");
  if (!key) throw new Error("PEXELS_API_KEY is not set in Supabase Edge Function secrets.");
  const r = await fetch("https://api.pexels.com" + path, { headers: { Authorization: key } });
  if (!r.ok) throw new Error(`Pexels ${r.status}`);
  return r.json();
}

async function unused(sources: string[]) {
  if (!sources.length) return new Set<string>();
  const { data } = await db.from("bot_media_used").select("source").in("source", sources);
  const used = new Set((data || []).map((r: Any) => r.source));
  return new Set(sources.filter((s) => !used.has(s)));
}

async function findMedia(kind: "image" | "reel", query: string, model: string): Promise<Media | null> {
  const q = encodeURIComponent(query);
  for (const page of [1 + Math.floor(Math.random() * 3), 1]) {
    if (kind === "image") {
      const res = await pexels(`/v1/search?query=${q}&orientation=portrait&per_page=20&page=${page}`);
      const photos = res.photos || [];
      const ok = await unused(photos.map((p: Any) => `pexels-photo-${p.id}`));
      for (const p of shuffle<Any>(photos.filter((p: Any) => ok.has(`pexels-photo-${p.id}`))).slice(0, 3)) {
        if (await hasFemale(model, [p.src.medium])) continue;
        const r = await fetch(p.src.portrait || p.src.large);
        if (!r.ok) continue;
        return { bytes: new Uint8Array(await r.arrayBuffer()), type: "image/jpeg", ext: "jpg", source: `pexels-photo-${p.id}` };
      }
    } else {
      const res = await pexels(`/videos/search?query=${q}&orientation=portrait&per_page=15&page=${page}`);
      const vids = (res.videos || []).filter((v: Any) => v.duration && v.duration <= 60);
      const ok = await unused(vids.map((v: Any) => `pexels-video-${v.id}`));
      for (const v of shuffle<Any>(vids.filter((v: Any) => ok.has(`pexels-video-${v.id}`))).slice(0, 3)) {
        const pics = (v.video_pictures || []).map((x: Any) => x.picture);
        const frames = [v.image, ...[0.15, 0.4, 0.65, 0.9].map((f) => pics[Math.floor(f * pics.length)])].filter(Boolean);
        if (await hasFemale(model, [...new Set(frames)].slice(0, 5) as string[])) continue;
        const files = (v.video_files || [])
          .filter((f: Any) => f.file_type === "video/mp4" && f.width && f.height)
          .sort((a: Any, b: Any) => a.height - b.height);
        const file = files.find((f: Any) => Math.min(f.width, f.height) >= 540) || files[files.length - 1];
        if (!file) continue;
        const r = await fetch(file.link);
        if (!r.ok) continue;
        const bytes = new Uint8Array(await r.arrayBuffer());
        if (bytes.length > 45 * 1024 * 1024) continue;
        return { bytes, type: "video/mp4", ext: "mp4", source: `pexels-video-${v.id}` };
      }
    }
  }
  return null;
}

// ---------- bot actions ----------
async function makePost(bot: Bot, model: string, forceKind?: "image" | "reel") {
  const kind = forceKind ?? (Math.random() * 100 < bot.reel_share ? "reel" : "image");
  const { data: recent } = await db.from("posts").select("caption").eq("author_id", bot.id)
    .order("created_at", { ascending: false }).limit(8);
  const plan = await ask(model, personaSystem(bot), `You are about to post a ${kind === "reel" ? "short vertical video (a reel)" : "photo"}.
Pick one of your interests and a specific subject within it.
1. "query": a stock-footage search query in English, 2-4 words, describing a scene with NO people at all (vehicles, machines, places, nature, space, animals, buildings, food, objects).
2. "caption": what you'd write when posting it, 1-2 short sentences in ${bot.language}.
Don't repeat these recent captions of yours: ${JSON.stringify((recent || []).map((r: Any) => r.caption).filter(Boolean))}
JSON: {"query": "...", "caption": "..."}`, 600);

  let media = await findMedia(kind, String(plan.query || ""), model);
  if (!media) media = await findMedia(kind, shuffle([...bot.interests])[0] || "landscape", model);
  if (!media) { await log(bot.id, "post-skipped", `No safe ${kind} found for "${plan.query}"`); return null; }

  const path = `${bot.id}/${crypto.randomUUID()}.${media.ext}`;
  const up = await db.storage.from("media").upload(path, media.bytes, { contentType: media.type, cacheControl: "31536000" });
  if (up.error) throw up.error;
  const caption = String(plan.caption || "").slice(0, 2200) || null;
  const { data: post, error } = await db.from("posts").insert({ author_id: bot.id, kind, media_path: path, caption }).select("id").single();
  if (error) { await db.storage.from("media").remove([path]); throw error; }
  await db.from("bot_media_used").insert({ source: media.source });
  await log(bot.id, "posted", `${kind}: ${caption ?? ""}`);
  return post.id;
}

async function engage(bot: Bot, model: string) {
  const now = new Date().toISOString();
  // Fresh posts by others that this bot hasn't looked at yet.
  const { data: recent } = await db.from("posts").select("id, kind, media_path, caption, author_id, created_at, profiles(username)")
    .neq("author_id", bot.id).gte("created_at", new Date(Date.now() - 7 * 864e5).toISOString())
    .order("created_at", { ascending: false }).limit(40);
  const ids = (recent || []).map((p: Any) => p.id);
  const { data: seen } = ids.length ? await db.from("bot_seen").select("post_id").eq("bot_id", bot.id).in("post_id", ids) : { data: [] };
  const seenSet = new Set((seen || []).map((s: Any) => s.post_id));
  const picks = shuffle((recent || []).filter((p: Any) => !seenSet.has(p.id))).slice(0, 4);

  // New comments from others on this bot's own posts.
  const { data: mine } = await db.from("posts").select("id, caption").eq("author_id", bot.id).order("created_at", { ascending: false }).limit(30);
  const mineIds = (mine || []).map((p: Any) => p.id);
  const { data: incoming } = mineIds.length
    ? await db.from("comments").select("id, post_id, body, user_id, profiles(username)").in("post_id", mineIds)
      .neq("user_id", bot.id).gt("created_at", bot.last_engage_at).order("created_at").limit(5)
    : { data: [] };

  if (!picks.length && !incoming?.length) {
    await db.from("bots").update({ last_engage_at: now }).eq("id", bot.id);
    return { reacted: 0, commented: 0 };
  }

  const pickIds = picks.map((p: Any) => p.id);
  const { data: others } = pickIds.length
    ? await db.from("comments").select("post_id, body, profiles(username)").in("post_id", pickIds).order("created_at", { ascending: false }).limit(30)
    : { data: [] };

  const content: Any[] = [];
  for (const [i, p] of picks.entries()) {
    const said = (others || []).filter((c: Any) => c.post_id === p.id).slice(0, 3).map((c: Any) => `@${uname(c.profiles)}: ${c.body}`);
    content.push({ type: "text", text: `POST ${i + 1} - a ${p.kind === "reel" ? "video reel" : "photo"} by @${uname(p.profiles)}. Caption: ${JSON.stringify(p.caption || "")}. Recent comments: ${said.length ? said.join(" | ") : "none"}` });
    if (p.kind === "image") {
      const { data: s } = await db.storage.from("media").createSignedUrl(p.media_path, 900);
      if (s?.signedUrl) content.push({ type: "image", source: { type: "url", url: s.signedUrl } });
    }
  }
  (incoming || []).forEach((c: Any, i: number) => {
    const post = (mine || []).find((m: Any) => m.id === c.post_id);
    content.push({ type: "text", text: `COMMENT ${i + 1} on your post (${JSON.stringify(post?.caption || "")}) from @${uname(c.profiles)}: ${JSON.stringify(c.body)}` });
  });
  content.push({ type: "text", text: `You are scrolling the app.
For each POST give: "relevance" 0-10 (how much it matches your interests), "appeal" -5 to 5 (how much you personally like it), and "comment" (what you'd comment, or "" if you'd scroll past without commenting).
If a post shows or is about women or girls: appeal 0 and comment "".
For each COMMENT on your posts give "reply" (your reply, or "" to ignore it).
JSON: {"posts": [{"n": 1, "relevance": 0, "appeal": 0, "comment": ""}], "replies": [{"n": 1, "reply": ""}]}` });

  const out = await ask(model, personaSystem(bot), content, 1500);
  let reacted = 0, commented = 0;

  for (const r of out.posts || []) {
    const p = picks[(r.n | 0) - 1]; if (!p) continue;
    const appeal = Number(r.appeal) || 0, rel = Number(r.relevance) || 0;
    // The owner's sliders decide how these opinions turn into likes/dislikes/comments.
    const pLike = clamp((0.1 + 0.08 * appeal + 0.03 * rel) * (bot.like_bias / 50), 0, 0.95);
    const pDislike = clamp((0.05 - 0.12 * appeal - 0.02 * rel) * (bot.dislike_bias / 50), 0, 0.9);
    const roll = Math.random();
    const value = roll < pLike ? 1 : roll < pLike + pDislike ? -1 : 0;
    if (value) { await db.from("reactions").upsert({ post_id: p.id, user_id: bot.id, value }); reacted++; }
    const pComment = (bot.chattiness / 100) * (0.3 + rel / 14);
    const text = String(r.comment || "").trim();
    let said = false;
    if (text && appeal !== 0 && Math.random() < pComment) {
      await db.from("comments").insert({ post_id: p.id, user_id: bot.id, body: text.slice(0, 1000) });
      commented++; said = true;
    }
    await log(bot.id, value === 1 ? "liked" : value === -1 ? "disliked" : "viewed",
      `@${uname(p.profiles)}'s ${p.kind}${said ? ` - commented: ${text}` : ""}`);
  }
  for (const r of out.replies || []) {
    const c = (incoming || [])[(r.n | 0) - 1]; const text = String(r.reply || "").trim();
    if (!c || !text || Math.random() > 0.4 + bot.chattiness / 200) continue;
    await db.from("comments").insert({ post_id: c.post_id, user_id: bot.id, body: `@${uname(c.profiles)} ${text}`.slice(0, 1000) });
    commented++;
    await log(bot.id, "replied", `to @${uname(c.profiles)}: ${text}`);
  }
  if (picks.length) await db.from("bot_seen").upsert(picks.map((p: Any) => ({ bot_id: bot.id, post_id: p.id })));
  await db.from("bots").update({ last_engage_at: now }).eq("id", bot.id);
  return { reacted, commented };
}

function localHour(tz: string) {
  try {
    return Number(new Intl.DateTimeFormat("en-US", { hour: "numeric", hourCycle: "h23", timeZone: tz }).format(new Date()));
  } catch { return new Date().getUTCHours(); }
}
function activeSpan(b: Bot) { return ((b.active_to - b.active_from + 24) % 24) || 24; }
function isActive(b: Bot) {
  const h = localHour(b.timezone), span = activeSpan(b);
  return ((h - b.active_from + 24) % 24) < span;
}
function nextPostDelayMs(b: Bot) {
  if (b.posts_per_day <= 0) return 365 * 864e5;
  const meanMs = (activeSpan(b) * 3600e3) / b.posts_per_day;            // spread across active hours
  return clamp(-Math.log(1 - Math.random()) * meanMs, 10 * 60e3, 3 * 864e5); // random, human-like gaps
}

async function loadBot(id: string): Promise<Bot> {
  const { data, error } = await db.from("bots").select("*, profiles!inner(username, display_name, bio)").eq("id", id).single();
  if (error || !data) throw new Error("Bot not found.");
  return data as Bot;
}
async function getSettings() {
  const { data } = await db.from("bot_settings").select("*").eq("id", 1).single();
  return data || { model: "claude-opus-5-5", paused: false };
}

async function tick() {
  const started = Date.now();
  const settings = await getSettings();
  if (settings.paused) return { paused: true };
  const { data } = await db.from("bots").select("*, profiles!inner(username, display_name, bio)").eq("enabled", true);
  const done: string[] = [];
  for (const bot of shuffle((data || []) as Bot[])) {
    if (Date.now() - started > 95_000) break;               // stay inside the function time limit
    if (!isActive(bot)) continue;
    try {
      if (bot.posts_per_day > 0 && new Date(bot.next_post_at).getTime() <= Date.now()) {
        await db.from("bots").update({ next_post_at: new Date(Date.now() + nextPostDelayMs(bot)).toISOString() }).eq("id", bot.id);
        await makePost(bot, settings.model);
        done.push(`${bot.profiles.username}:post`);
      } else if (Math.random() < 0.25 + bot.chattiness / 250) {   // not "online" every tick
        await engage(bot, settings.model);
        done.push(`${bot.profiles.username}:engage`);
      }
    } catch (e) {
      await log(bot.id, "error", String((e as Error).message || e));
    }
  }
  return { done };
}

// ---------- studio ----------
const BOT_FIELDS = ["persona", "interests", "language", "friendliness", "like_bias", "dislike_bias", "chattiness",
  "posts_per_day", "reel_share", "active_from", "active_to", "timezone", "enabled"];
function pickBotFields(cfg: Any) {
  const out: Any = {};
  for (const k of BOT_FIELDS) if (cfg[k] !== undefined) out[k] = cfg[k];
  if (typeof out.interests === "string") out.interests = out.interests.split(",").map((s: string) => s.trim()).filter(Boolean);
  for (const k of ["friendliness", "like_bias", "dislike_bias", "chattiness", "reel_share"]) if (k in out) out[k] = clamp(Math.round(+out[k]), 0, 100);
  if ("posts_per_day" in out) out.posts_per_day = clamp(+out.posts_per_day, 0, 48);
  if ("active_from" in out) out.active_from = clamp(Math.round(+out.active_from), 0, 23);
  if ("active_to" in out) out.active_to = clamp(Math.round(+out.active_to), 0, 24);
  return out;
}

async function draft(prompt: string, count: number, model: string) {
  const n = clamp(Math.round(count || 1), 1, 10);
  const out = await ask(model, "You design characters for a small private photo and video sharing app. Reply with JSON only.",
    `Create ${n} distinct personas for app members from this request: ${JSON.stringify(prompt)}
Every persona is a man (male name, male identity). None of them post about or talk about women or girls.
If the request names a real famous person, create an original fictional character inspired by that kind of public figure, with a different name. Never impersonate a real person.
For each persona give:
- "name": first name (optionally a last name)
- "username": lowercase, 3-20 chars, letters/numbers/_/. only, unique in this list
- "bio": short profile bio (may include an emoji)
- "persona": 3-5 sentences: background, personality, how he writes, quirks and opinions. This steers his behaviour.
- "interests": 3-6 short English tags
- "language": "English", "Arabic", or "Arabic and English mix" (follow the request; default English)
- "friendliness", "like_bias", "dislike_bias", "chattiness": 0-100 each, matching his personality
- "posts_per_day": 0.5-6
- "reel_share": 0-100 (percent of his posts that are videos)
- "active_from", "active_to": local hours 0-23 when he is usually online
- "avatar_query": 2-4 word English stock-photo query for his profile picture: an object or scene tied to his interests, no people
JSON: {"bots": [ ... ]}`, 1200 * n + 1000);
  return out.bots || [];
}

async function createBot(cfg: Any, model: string) {
  const username = String(cfg.username || cfg.name || "").trim().toLowerCase().replace(/[^a-z0-9_.]/g, "");
  if (!/^[a-z0-9_.]{2,30}$/.test(username)) throw new Error("Username: 2-30 characters, letters, numbers, _ or .");
  if (!String(cfg.persona || "").trim()) throw new Error("Describe the bot's persona.");
  const email = `bot.${crypto.randomUUID().slice(0, 12)}@bots.crimson.invalid`;
  const { error: aErr } = await db.from("allowed_emails").insert({ email, username });
  if (aErr) throw new Error(aErr.code === "23505" ? "That username is taken." : aErr.message);
  const password = crypto.randomUUID() + crypto.randomUUID();
  const { data: u, error } = await db.auth.admin.createUser({ email, password, email_confirm: true });
  if (error) { await db.from("allowed_emails").delete().eq("email", email); throw error; }
  const id = u.user.id;
  await db.from("profiles").update({
    is_bot: true, display_name: String(cfg.name || username).slice(0, 60), bio: String(cfg.bio || "").slice(0, 300) || null,
  }).eq("id", id);
  const { error: bErr } = await db.from("bots").insert({
    id, ...pickBotFields({ ...cfg, persona: String(cfg.persona).slice(0, 3000) }),
    next_post_at: new Date(Date.now() + rand(5, 45) * 60e3).toISOString(),
  });
  if (bErr) { await db.auth.admin.deleteUser(id); throw bErr; }
  // Profile picture from his interests (screened like everything else).
  try {
    const q = String(cfg.avatar_query || (cfg.interests || [])[0] || "city night");
    const m = await findMedia("image", q, model);
    if (m) {
      const path = `${id}/avatar-${Date.now()}.jpg`;
      const up = await db.storage.from("media").upload(path, m.bytes, { contentType: m.type });
      if (!up.error) { await db.from("profiles").update({ avatar_path: path }).eq("id", id); await db.from("bot_media_used").insert({ source: m.source }); }
    }
  } catch (e) { await log(id, "error", "Avatar: " + (e as Error).message); }
  await log(id, "created", `@${username}`);
  return id;
}

async function deleteAccount(id: string) {
  for (;;) {
    const { data: files } = await db.storage.from("media").list(id, { limit: 1000 });
    if (!files?.length) break;
    await db.storage.from("media").remove(files.map((f) => `${id}/${f.name}`));
    if (files.length < 1000) break;
  }
  const { data: u } = await db.auth.admin.getUserById(id);
  const { error } = await db.auth.admin.deleteUser(id);
  if (error) throw error;
  if (u?.user?.email) await db.from("allowed_emails").delete().eq("email", u.user.email.toLowerCase());
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);
  let body: Any;
  try { body = await req.json(); } catch { return json({ error: "Bad JSON" }, 400); }

  try {
    if (body.action === "tick") {
      const { data: s } = await db.from("bot_secret").select("value").eq("id", 1).single();
      if (!s || req.headers.get("x-bot-secret") !== s.value) return json({ error: "Forbidden" }, 403);
      return json(await tick());
    }

    // Studio: signed-in owner only.
    const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
    const { data: who } = await db.auth.getUser(token);
    if (!who?.user) return json({ error: "Sign in first." }, 401);
    const { data: me } = await db.from("profiles").select("is_admin").eq("id", who.user.id).single();
    if (!me?.is_admin) return json({ error: "Only the owner can manage bots." }, 403);
    const settings = await getSettings();

    switch (body.action) {
      case "settings": {
        const patch: Any = {};
        if (MODELS.includes(body.model)) patch.model = body.model;
        if (typeof body.paused === "boolean") patch.paused = body.paused;
        if (Object.keys(patch).length) await db.from("bot_settings").update(patch).eq("id", 1);
        return json({ ok: true, ...(await getSettings()), models: MODELS });
      }
      case "draft":
        return json({ bots: await draft(String(body.prompt || "").slice(0, 1000), body.count, settings.model) });
      case "create":
        return json({ ok: true, id: await createBot(body.bot || {}, settings.model) });
      case "update": {
        const b = body.bot || {};
        const fields = pickBotFields(b);
        if (Object.keys(fields).length) {
          const { error } = await db.from("bots").update(fields).eq("id", body.id);
          if (error) throw error;
        }
        const prof: Any = {};
        if (b.name !== undefined) prof.display_name = String(b.name).slice(0, 60);
        if (b.bio !== undefined) prof.bio = String(b.bio).slice(0, 300) || null;
        if (Object.keys(prof).length) await db.from("profiles").update(prof).eq("id", body.id);
        return json({ ok: true });
      }
      case "delete": {
        const { data: isBot } = await db.from("bots").select("id").eq("id", body.id).maybeSingle();
        if (!isBot) return json({ error: "Not a bot." }, 400);
        await deleteAccount(body.id);
        return json({ ok: true });
      }
      case "run": {
        const bot = await loadBot(body.id);
        if (body.what === "post") {
          const id = await makePost(bot, settings.model, body.kind === "reel" ? "reel" : body.kind === "image" ? "image" : undefined);
          return id ? json({ ok: true, post_id: id }) : json({ error: "Couldn't find a safe photo/video for that topic. Try again." }, 400);
        }
        return json({ ok: true, ...(await engage(bot, settings.model)) });
      }
    }
    return json({ error: "Unknown action" }, 400);
  } catch (e) {
    return json({ error: String((e as Error).message || e) }, 500);
  }
});
