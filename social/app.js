import { createClient } from "https://esm.sh/@supabase/supabase-js@2.49.1";

const cfg = window.CRIMSON_CONFIG;
const sb = createClient(cfg.supabaseUrl, cfg.supabaseKey);
const $app = document.getElementById("app");
const PAGE = 8;

let me = null;          // my profile row
let muted = true;       // shared mute state for videos
const store = new Map(); // post id -> post row from post_feed

// ---------- tiny helpers ----------
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const qs = (sel, el = document) => el.querySelector(sel);
const qsa = (sel, el = document) => [...el.querySelectorAll(sel)];
const fmt = (n) => (n >= 1e6 ? (n / 1e6).toFixed(1) + "M" : n >= 1e4 ? Math.round(n / 1e3) + "K" : String(n));

function ago(ts) {
  const s = Math.max(1, (Date.now() - new Date(ts)) / 1000);
  if (s < 60) return "now";
  const m = s / 60; if (m < 60) return Math.floor(m) + "m";
  const h = m / 60; if (h < 24) return Math.floor(h) + "h";
  const d = h / 24; if (d < 7) return Math.floor(d) + "d";
  return new Date(ts).toLocaleDateString(undefined, { month: "short", day: "numeric", year: d > 300 ? "numeric" : undefined });
}

let toastTimer;
function toast(msg) {
  const t = document.getElementById("toast");
  t.textContent = msg; t.classList.add("on");
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove("on"), 2600);
}

const P = {
  heart: '<path d="M12 20.5l-1.2-1.1C6 15.1 3 12.3 3 8.9 3 6.2 5.1 4 7.8 4c1.5 0 3 .7 4.2 1.9C13.2 4.7 14.7 4 16.2 4 18.9 4 21 6.2 21 8.9c0 3.4-3 6.2-7.8 10.5L12 20.5z"/>',
  down: '<path d="M10 15v4a3 3 0 0 0 3 3l4-9V2H5.7a2 2 0 0 0-2 1.7l-1.4 9a2 2 0 0 0 2 2.3H10z"/><path d="M17 2h2.7A2.3 2.3 0 0 1 22 4.3v6.4a2.3 2.3 0 0 1-2.3 2.3H17"/>',
  comment: '<path d="M21 11.5a8.4 8.4 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.4 8.4 0 0 1-3.8-.9L3 21l1.9-5.7a8.4 8.4 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.4 8.4 0 0 1 3.8-.9h.5a8.5 8.5 0 0 1 8 8v.5z"/>',
  home: '<path d="M3 10.5L12 3l9 7.5V21h-6v-6H9v6H3z"/>',
  reels: '<rect x="3" y="3" width="18" height="18" rx="5"/><path d="M3 8h18M8 3l3 5M14 3l3 5"/><path d="M10.5 11.5v5l4-2.5z"/>',
  plus: '<rect x="3" y="3" width="18" height="18" rx="5"/><path d="M12 8v8M8 12h8"/>',
  shield: '<path d="M12 2.5l8 3v6c0 5-3.5 9-8 10.5-4.5-1.5-8-5.5-8-10.5v-6z"/><path d="M9 12l2 2 4-4"/>',
  more: '<circle cx="5" cy="12" r="1.3"/><circle cx="12" cy="12" r="1.3"/><circle cx="19" cy="12" r="1.3"/>',
  volOn: '<path d="M11 5L6 9H2v6h4l5 4z"/><path d="M15.5 8.5a5 5 0 0 1 0 7M19 5a10 10 0 0 1 0 14"/>',
  volOff: '<path d="M11 5L6 9H2v6h4l5 4z"/><path d="M23 9l-6 6M17 9l6 6"/>',
  play: '<path d="M7 4.5v15l12-7.5z"/>',
  image: '<rect x="3" y="3" width="18" height="18" rx="3"/><circle cx="8.5" cy="8.5" r="1.8"/><path d="M21 15l-5-5L5 21"/>',
  grid: '<rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/><rect x="14" y="14" width="7" height="7"/>',
  back: '<path d="M15 18l-6-6 6-6"/>',
  out: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>',
  camera: '<path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/>',
};
const ico = (name, fill = false) =>
  `<svg viewBox="0 0 24 24" fill="${fill ? "currentColor" : "none"}" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${P[name]}</svg>`;

// ---------- private media: signed URLs, cached ----------
const urlCache = new Map();
async function sign(paths) {
  const now = Date.now();
  const need = [...new Set(paths.filter((p) => p && !(urlCache.get(p)?.exp > now)))];
  if (!need.length) return;
  const { data } = await sb.storage.from("media").createSignedUrls(need, 6 * 3600);
  (data || []).forEach((d) => d.signedUrl && urlCache.set(d.path, { url: d.signedUrl, exp: now + 5 * 3600e3 }));
}
const url = (p) => (p ? urlCache.get(p)?.url || "" : "");

function avatar(profile, cls = "") {
  const u = url(profile?.avatar_path);
  if (u) return `<img class="avatar ${cls}" src="${esc(u)}" alt="">`;
  return `<span class="avatar ${cls}">${esc((profile?.display_name || profile?.username || "?")[0].toUpperCase())}</span>`;
}

// ---------- function call helper ----------
async function adminCall(body) {
  const { data, error } = await sb.functions.invoke("admin-users", { body });
  if (error) {
    let msg = error.message;
    try { msg = (await error.context.json()).error || msg; } catch {}
    throw new Error(msg);
  }
  return data;
}

// ---------- layers (sheets / overlays) that the phone's back button closes ----------
const layers = [];
function openLayer(nodes, onClose) {
  layers.push({ nodes, onClose });
  history.pushState({ layer: layers.length }, "");
}
function closeTopLayer() { if (layers.length) history.back(); }
window.addEventListener("popstate", () => {
  const l = layers.pop();
  if (!l) return;
  l.nodes.forEach((n) => n.remove());
  l.onClose?.();
});

function sheet(title, inner, { onClose } = {}) {
  const root = document.getElementById("sheet-root");
  const bd = document.createElement("div"); bd.className = "backdrop";
  const sh = document.createElement("div"); sh.className = "sheet";
  sh.innerHTML = `<div class="grab"></div>${title ? `<h3>${esc(title)}</h3>` : ""}${inner}`;
  bd.onclick = closeTopLayer;
  root.append(bd, sh);
  openLayer([bd, sh], onClose);
  return sh;
}

function confirmSheet(text, okLabel = "Delete") {
  return new Promise((resolve) => {
    let answered = false;
    const sh = sheet(text, `<div class="menu"><button class="danger" data-ok>${esc(okLabel)}</button><button data-no>Cancel</button></div>`,
      { onClose: () => !answered && resolve(false) });
    sh.querySelector("[data-ok]").onclick = () => { answered = true; resolve(true); closeTopLayer(); };
    sh.querySelector("[data-no]").onclick = () => closeTopLayer();
  });
}

// ---------- video autoplay when visible ----------
const vidObserver = new IntersectionObserver((entries) => {
  for (const e of entries) {
    const v = e.target;
    if (e.isIntersecting && e.intersectionRatio >= 0.6) {
      v.muted = muted;
      v.play().catch(() => {});
      v.closest(".reel")?.querySelector(".paused")?.classList.add("hidden");
    } else {
      v.pause();
    }
  }
}, { threshold: [0, 0.6] });
function watchVideos(root) { qsa("video[data-auto]", root).forEach((v) => vidObserver.observe(v)); }
function setMuted(m) {
  muted = m;
  qsa("video[data-auto]").forEach((v) => (v.muted = m));
  qsa("[data-act=mute]").forEach((b) => (b.innerHTML = ico(m ? "volOff" : "volOn")));
}

// ---------- auth screens ----------
function renderSignIn(msg = "") {
  document.body.classList.remove("reels-mode");
  $app.innerHTML = `
  <div class="auth"><form class="auth-card" id="f">
    <div class="logo-mark"></div>
    <h1 class="brand">Crimson</h1>
    <p class="sub">Members only. Sign in to continue.</p>
    <input class="field" name="email" type="email" placeholder="Email" autocomplete="username" required>
    <input class="field" name="password" type="password" placeholder="Password" autocomplete="current-password" required>
    <div class="err">${esc(msg)}</div>
    <button class="btn primary block">Sign in</button>
    <p class="auth-foot">No account? Only the owner can add members.<br><a class="link" href="#/setup">Owner setup</a></p>
  </form></div>`;
  qs("#f").onsubmit = async (e) => {
    e.preventDefault();
    const f = new FormData(e.target), btn = qs("button", e.target);
    btn.disabled = true;
    const { error } = await sb.auth.signInWithPassword({ email: f.get("email").trim(), password: f.get("password") });
    btn.disabled = false;
    if (error) qs(".err").textContent = error.message === "Invalid login credentials" ? "Wrong email or password." : error.message;
  };
}

function renderSetup() {
  document.body.classList.remove("reels-mode");
  $app.innerHTML = `
  <div class="auth"><form class="auth-card" id="f">
    <div class="logo-mark"></div>
    <h1 class="brand">Owner setup</h1>
    <p class="sub">Create the owner account once. Only the owner can add other members.</p>
    <input class="field" name="code" placeholder="Setup code" autocomplete="off" required>
    <input class="field" name="username" placeholder="Username (e.g. saeed)" autocapitalize="none" required>
    <input class="field" name="email" type="email" placeholder="Email" autocomplete="username" required>
    <input class="field" name="password" type="password" placeholder="Password (8+ characters)" minlength="8" autocomplete="new-password" required>
    <div class="err"></div>
    <button class="btn primary block">Create owner account</button>
    <p class="auth-foot"><a class="link" href="#/">Back to sign in</a></p>
  </form></div>`;
  qs("#f").onsubmit = async (e) => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.target)), btn = qs("button", e.target);
    btn.disabled = true; qs(".err").textContent = "";
    try {
      await adminCall({ action: "setup", ...f });
      await sb.auth.signInWithPassword({ email: f.email.trim(), password: f.password });
      location.hash = "#/";
    } catch (err) {
      qs(".err").textContent = err.message;
    } finally { btn.disabled = false; }
  };
}

// ---------- shell ----------
function shell(title, body, { brand = false, right = "", back = false } = {}) {
  const r = (location.hash || "#/").split("?")[0].split("/")[1] || "";
  const on = (k) => (k === r ? "on" : "");
  $app.innerHTML = `
  <header class="topbar">
    ${back ? `<button class="icon-btn" data-act="back" aria-label="Back">${ico("back")}</button>` : ""}
    <div class="title ${brand ? "brandy" : ""}">${esc(title)}</div>${right}
  </header>
  <main class="view" id="view">${body}</main>
  <nav class="nav">
    <a href="#/" class="${on("")}" aria-label="Home">${ico("home", r === "")}</a>
    <a href="#/reels" class="${on("reels")}" aria-label="Reels">${ico("reels")}</a>
    <a href="#/new" class="${on("new")}" aria-label="New post">${ico("plus")}</a>
    ${me.is_admin ? `<a href="#/admin" class="${on("admin")}" aria-label="Members">${ico("shield")}</a>` : ""}
    <a href="#/u/${esc(me.username)}" class="${r === "u" && location.hash.split("/")[2] === me.username ? "on" : ""}" aria-label="Profile">${avatar(me)}</a>
  </nav>`;
  return qs("#view");
}

// ---------- post card ----------
function actionsHTML(p) {
  return `
    <button class="act ${p.my_reaction === 1 ? "liked" : ""}" data-act="like" data-id="${p.id}" aria-label="Like">${ico("heart", p.my_reaction === 1)}<span class="n">${fmt(p.like_count)}</span></button>
    <button class="act ${p.my_reaction === -1 ? "disliked" : ""}" data-act="dislike" data-id="${p.id}" aria-label="Dislike">${ico("down", p.my_reaction === -1)}<span class="n">${fmt(p.dislike_count)}</span></button>
    <button class="act" data-act="comments" data-id="${p.id}" aria-label="Comments">${ico("comment")}<span class="n">${fmt(p.comment_count)}</span></button>`;
}

function postCard(p) {
  const media = p.kind === "reel"
    ? `<video data-auto playsinline loop muted preload="metadata" src="${esc(url(p.media_path))}"></video>
       <button class="mute icon-btn" data-act="mute" style="position:absolute;right:10px;bottom:10px;background:rgba(0,0,0,.5);color:#fff">${ico(muted ? "volOff" : "volOn")}</button>`
    : `<img src="${esc(url(p.media_path))}" alt="" loading="lazy" decoding="async">`;
  return `
  <article class="post" data-post="${p.id}">
    <div class="post-head">
      <a href="#/u/${esc(p.username)}" class="ring">${avatar(p)}</a>
      <div class="who"><a href="#/u/${esc(p.username)}" class="name">${esc(p.username)}</a>
        <div class="when">${p.kind === "reel" ? "Reel · " : ""}${ago(p.created_at)}</div></div>
      <button class="icon-btn" data-act="menu" data-id="${p.id}" aria-label="More">${ico("more")}</button>
    </div>
    <div class="media" data-tap="${p.id}">${media}<div class="burst">${ico("heart", true)}</div></div>
    <div class="actions" data-actions="${p.id}">${actionsHTML(p)}</div>
    ${p.caption ? `<div class="caption"><b>${esc(p.username)}</b>${esc(p.caption)}</div>` : ""}
    ${p.comment_count ? `<button class="more-comments" data-act="comments" data-id="${p.id}">View ${p.comment_count === 1 ? "1 comment" : `all ${p.comment_count} comments`}</button>` : ""}
  </article>`;
}

function reelHTML(p) {
  return `
  <section class="reel" data-post="${p.id}">
    <video data-auto playsinline loop muted preload="metadata" src="${esc(url(p.media_path))}"></video>
    <div class="shade"></div>
    <div class="tapzone" data-tap="${p.id}" style="position:absolute;inset:0"></div>
    <div class="paused hidden">${ico("play", true)}</div>
    <div class="burst">${ico("heart", true)}</div>
    <button class="mute" data-act="mute" aria-label="Sound">${ico(muted ? "volOff" : "volOn")}</button>
    <div class="side" data-actions="${p.id}" data-variant="reel">${actionsHTML(p)}
      <button class="act" data-act="menu" data-id="${p.id}" aria-label="More">${ico("more")}</button></div>
    <div class="info">
      <a class="who" href="#/u/${esc(p.username)}">${avatar(p)}${esc(p.username)}</a>
      ${p.caption ? `<div class="cap">${esc(p.caption)}</div>` : ""}
    </div>
  </section>`;
}

function refreshPost(id) {
  const p = store.get(id); if (!p) return;
  qsa(`[data-actions="${id}"]`).forEach((el) => {
    const extra = el.dataset.variant === "reel" ? `<button class="act" data-act="menu" data-id="${p.id}" aria-label="More">${ico("more")}</button>` : "";
    el.innerHTML = actionsHTML(p) + extra;
  });
  qsa(`[data-post="${id}"] .more-comments`).forEach((el) => {
    el.textContent = p.comment_count ? `View ${p.comment_count === 1 ? "1 comment" : `all ${p.comment_count} comments`}` : "";
  });
}

async function hydrate(rows) {
  await sign(rows.flatMap((r) => [r.media_path, r.avatar_path]));
  rows.forEach((r) => store.set(r.id, r));
  return rows;
}

// ---------- reactions ----------
const pending = new Set();
async function react(id, value, { onlyAdd = false } = {}) {
  const p = store.get(id); if (!p || pending.has(id)) return;
  const prev = p.my_reaction ?? null;
  if (onlyAdd && prev === value) return;
  const next = prev === value ? null : value;
  const apply = (from, to) => {
    if (from === 1) p.like_count--; if (from === -1) p.dislike_count--;
    if (to === 1) p.like_count++; if (to === -1) p.dislike_count++;
    p.my_reaction = to;
  };
  apply(prev, next); refreshPost(id);
  pending.add(id);
  const { error } = next === null
    ? await sb.from("reactions").delete().match({ post_id: id, user_id: me.id })
    : await sb.from("reactions").upsert({ post_id: id, user_id: me.id, value: next });
  pending.delete(id);
  if (error) { apply(next, prev); refreshPost(id); toast("Couldn't save. Check your connection."); }
}

function burst(el) {
  const b = el.parentElement.querySelector(".burst") || el.querySelector(".burst");
  if (!b) return;
  b.classList.remove("go"); void b.offsetWidth; b.classList.add("go");
}

// double-tap = like; single tap on a reel = pause/play
let lastTap = { id: null, t: 0 }, tapTimer;
document.addEventListener("click", (e) => {
  const tz = e.target.closest("[data-tap]");
  if (!tz || e.target.closest("[data-act]")) return;
  const id = tz.dataset.tap, now = Date.now();
  if (lastTap.id === id && now - lastTap.t < 300) {
    clearTimeout(tapTimer); lastTap = { id: null, t: 0 };
    burst(tz); react(id, 1, { onlyAdd: true });
    return;
  }
  lastTap = { id, t: now };
  const reel = tz.closest(".reel");
  if (reel) {
    tapTimer = setTimeout(() => {
      const v = qs("video", reel), ic = qs(".paused", reel);
      if (v.paused) { v.play(); ic.classList.add("hidden"); } else { v.pause(); ic.classList.remove("hidden"); }
    }, 300);
  }
});

// ---------- global action buttons ----------
document.addEventListener("click", async (e) => {
  const b = e.target.closest("[data-act]"); if (!b) return;
  const id = b.dataset.id, act = b.dataset.act;
  if (act === "like") react(id, 1);
  else if (act === "dislike") react(id, -1);
  else if (act === "comments") openComments(id);
  else if (act === "menu") openPostMenu(id);
  else if (act === "mute") { e.stopPropagation(); setMuted(!muted); }
  else if (act === "back") { if (layers.length) closeTopLayer(); else history.length > 1 ? history.back() : (location.hash = "#/"); }
});

// ---------- comments ----------
async function openComments(postId) {
  const p = store.get(postId);
  const sh = sheet("Comments", `
    <div class="body"><div class="loader"><div class="spin"></div></div></div>
    <form class="composer">${avatar(me)}<input placeholder="Add a comment…" maxlength="1000" enterkeyhint="send"><button disabled>Post</button></form>`);
  const body = qs(".body", sh), input = qs("input", sh), send = qs("button", qs(".composer", sh));

  const canDelete = (c) => c.user_id === me.id || me.is_admin || p?.author_id === me.id;
  const row = (c) => `
    <div class="comment" data-cid="${c.id}">
      <a href="#/u/${esc(c.profiles.username)}">${avatar(c.profiles)}</a>
      <div class="txt"><b>${esc(c.profiles.username)}</b>${esc(c.body)}
        <div class="meta">${ago(c.created_at)}${canDelete(c) ? `<button data-del="${c.id}">Delete</button>` : ""}</div></div>
    </div>`;

  const { data, error } = await sb.from("comments")
    .select("id, body, created_at, user_id, profiles(username, display_name, avatar_path)")
    .eq("post_id", postId).order("created_at");
  if (error) { body.innerHTML = `<div class="empty">Couldn't load comments.</div>`; return; }
  await sign(data.map((c) => c.profiles?.avatar_path));
  const render = (list) => {
    body.innerHTML = list.length ? list.map(row).join("") : `<div class="empty" style="padding:30px">No comments yet. Start the conversation.</div>`;
  };
  render(data);

  input.oninput = () => (send.disabled = !input.value.trim());
  qs(".composer", sh).onsubmit = async (e) => {
    e.preventDefault();
    const text = input.value.trim(); if (!text) return;
    send.disabled = true;
    const { data: c, error } = await sb.from("comments")
      .insert({ post_id: postId, user_id: me.id, body: text })
      .select("id, body, created_at, user_id, profiles(username, display_name, avatar_path)").single();
    if (error) { toast("Couldn't post comment."); send.disabled = false; return; }
    input.value = "";
    data.push(c); render(data); body.scrollTop = body.scrollHeight;
    if (p) { p.comment_count++; refreshPost(postId); }
  };
  body.onclick = async (e) => {
    const d = e.target.closest("[data-del]"); if (!d) return;
    const { error } = await sb.from("comments").delete().eq("id", d.dataset.del);
    if (error) return toast("Couldn't delete.");
    const i = data.findIndex((c) => c.id === d.dataset.del); data.splice(i, 1); render(data);
    if (p) { p.comment_count--; refreshPost(postId); }
  };
}

// ---------- post menu ----------
function openPostMenu(id) {
  const p = store.get(id); if (!p) return;
  const mine = p.author_id === me.id, can = mine || me.is_admin;
  const sh = sheet(null, `<div class="menu">
    ${can ? `<button class="danger" data-x="del">Delete ${p.kind === "reel" ? "reel" : "post"}</button>` : ""}
    <button data-x="profile">Go to @${esc(p.username)}</button>
    <button data-x="cancel">Cancel</button></div>`);
  sh.onclick = async (e) => {
    const x = e.target.closest("[data-x]")?.dataset.x; if (!x) return;
    if (x === "cancel") return closeTopLayer();
    if (x === "profile") { closeTopLayer(); setTimeout(() => (location.hash = `#/u/${p.username}`), 50); return; }
    if (x === "del") {
      closeTopLayer();
      await new Promise((r) => setTimeout(r, 60));
      if (!(await confirmSheet("Delete this for everyone?"))) return;
      const { error } = await sb.from("posts").delete().eq("id", id);
      if (error) return toast("Couldn't delete.");
      await sb.storage.from("media").remove([p.media_path]);
      store.delete(id);
      qsa(`[data-post="${id}"]`).forEach((el) => el.remove());
      qsa(`[data-cell="${id}"]`).forEach((el) => el.remove());
      toast("Deleted");
    }
  };
}

// ---------- feeds ----------
function infinite(container, sentinel, loadMore) {
  let busy = false, done = false;
  const io = new IntersectionObserver(async ([e]) => {
    if (!e.isIntersecting || busy || done) return;
    busy = true;
    done = !(await loadMore());
    busy = false;
    if (done) { sentinel.remove(); io.disconnect(); }
    else { io.unobserve(sentinel); io.observe(sentinel); }
  }, { rootMargin: "800px" });
  io.observe(sentinel);
  return io;
}

async function renderHome() {
  document.body.classList.remove("reels-mode");
  const view = shell("Crimson", `<div id="feed"></div><div class="loader" id="more"><div class="spin"></div></div>`, { brand: true });
  const feed = qs("#feed", view);
  let offset = 0;
  infinite(feed, qs("#more", view), async () => {
    const { data, error } = await sb.from("post_feed").select("*").order("created_at", { ascending: false }).range(offset, offset + PAGE - 1);
    if (error) { toast("Couldn't load the feed."); return false; }
    await hydrate(data);
    if (!data.length && offset === 0) {
      feed.innerHTML = `<div class="empty">${ico("image")}<b>Nothing here yet</b><br>Share the first photo with the <a class="link" href="#/new">+</a> button.</div>`;
    }
    feed.insertAdjacentHTML("beforeend", data.map(postCard).join(""));
    watchVideos(feed);
    offset += data.length;
    return data.length === PAGE;
  });
}

async function renderReels() {
  document.body.classList.add("reels-mode");
  const view = shell("Reels", `<div class="reels" id="reels"></div>`);
  const box = qs("#reels", view);
  let offset = 0, loading = false, done = false;
  const load = async () => {
    if (loading || done) return; loading = true;
    const { data, error } = await sb.from("post_feed").select("*").eq("kind", "reel").order("created_at", { ascending: false }).range(offset, offset + 4);
    loading = false;
    if (error) return toast("Couldn't load reels.");
    await hydrate(data);
    if (!data.length && offset === 0) {
      box.innerHTML = `<div class="empty">${ico("reels")}<b>No reels yet</b><br><a class="link" href="#/new?reel">Post the first reel</a></div>`;
    }
    box.insertAdjacentHTML("beforeend", data.map(reelHTML).join(""));
    watchVideos(box);
    offset += data.length;
    if (data.length < 5) done = true;
  };
  box.addEventListener("scroll", () => {
    if (box.scrollTop + box.clientHeight * 3 > box.scrollHeight) load();
  }, { passive: true });
  await load();
}

// ---------- new post ----------
async function shrinkImage(file, max = 1440, quality = 0.88) {
  if (file.type === "image/gif") return file;
  try {
    const bmp = await createImageBitmap(file, { imageOrientation: "from-image" });
    const scale = Math.min(1, max / Math.max(bmp.width, bmp.height));
    if (scale === 1 && file.size < 1.5e6) return file;
    const c = document.createElement("canvas");
    c.width = Math.round(bmp.width * scale); c.height = Math.round(bmp.height * scale);
    c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height);
    return await new Promise((r) => c.toBlob((b) => r(b || file), "image/jpeg", quality));
  } catch { return file; }
}

function renderNew() {
  document.body.classList.remove("reels-mode");
  let kind = location.hash.includes("reel") ? "reel" : "image", file = null, preview = null;
  const view = shell("New post", `
    <form class="pad" id="f">
      <div class="seg">
        <button type="button" data-kind="image">${ico("image")} Photo</button>
        <button type="button" data-kind="reel">${ico("reels")} Reel</button>
      </div>
      <label class="pick" id="pick"><input type="file" hidden id="file">
        <div id="pick-msg"></div></label>
      <textarea class="field" name="caption" maxlength="2200" placeholder="Write a caption…"></textarea>
      <div class="progress hidden" id="prog"><i></i></div>
      <div class="err"></div>
      <button class="btn primary block" id="share" disabled>Share</button>
    </form>`);
  const pick = qs("#pick", view), input = qs("#file", view), share = qs("#share", view), err = qs(".err", view);

  const setKind = (k) => {
    kind = k; file = null; if (preview) URL.revokeObjectURL(preview);
    qsa("[data-kind]", view).forEach((b) => b.classList.toggle("on", b.dataset.kind === k));
    input.accept = k === "reel" ? "video/*" : "image/*";
    input.value = "";
    pick.classList.toggle("reel", k === "reel");
    qsa("img,video", pick).forEach((n) => n.remove());
    qs("#pick-msg", pick).innerHTML = `${ico(k === "reel" ? "reels" : "image")}<div>Tap to choose a ${k === "reel" ? "video" : "photo"}</div>`;
    share.disabled = true; err.textContent = "";
  };
  qsa("[data-kind]", view).forEach((b) => (b.onclick = () => setKind(b.dataset.kind)));
  setKind(kind);

  input.onchange = () => {
    const f = input.files[0]; if (!f) return;
    err.textContent = "";
    if (kind === "reel" && !f.type.startsWith("video/")) return (err.textContent = "Pick a video for a reel.");
    if (kind === "image" && !f.type.startsWith("image/")) return (err.textContent = "Pick a photo.");
    if (f.size > 50 * 1024 * 1024) return (err.textContent = "That file is over 50 MB. Trim or compress the video first.");
    file = f; if (preview) URL.revokeObjectURL(preview);
    preview = URL.createObjectURL(f);
    qsa("img,video", pick).forEach((n) => n.remove());
    pick.insertAdjacentHTML("beforeend", kind === "reel"
      ? `<video src="${preview}" autoplay muted loop playsinline></video>`
      : `<img src="${preview}" alt="">`);
    share.disabled = false;
  };

  qs("#f", view).onsubmit = async (e) => {
    e.preventDefault(); if (!file) return;
    share.disabled = true; share.textContent = "Uploading…";
    const prog = qs("#prog", view); prog.classList.remove("hidden");
    const bar = qs("i", prog); let pct = 5; bar.style.width = "5%";
    const tick = setInterval(() => { pct = Math.min(90, pct + (95 - pct) * 0.05); bar.style.width = pct + "%"; }, 300);
    try {
      const blob = kind === "image" ? await shrinkImage(file) : file;
      const ext = kind === "image" ? (blob.type === "image/gif" ? "gif" : blob.type === "image/png" ? "png" : "jpg") : (file.name.split(".").pop() || "mp4").toLowerCase();
      const path = `${me.id}/${crypto.randomUUID()}.${ext}`;
      const up = await sb.storage.from("media").upload(path, blob, { contentType: blob.type || file.type || (kind === "reel" ? "video/mp4" : "image/jpeg"), cacheControl: "31536000" });
      if (up.error) throw up.error;
      const caption = new FormData(e.target).get("caption").trim() || null;
      const { error } = await sb.from("posts").insert({ author_id: me.id, kind, media_path: path, caption });
      if (error) { await sb.storage.from("media").remove([path]); throw error; }
      bar.style.width = "100%";
      toast(kind === "reel" ? "Reel shared" : "Posted");
      location.hash = kind === "reel" ? "#/reels" : "#/";
    } catch (ex) {
      err.textContent = "Upload failed: " + (ex.message || ex);
      share.disabled = false; share.textContent = "Share";
    } finally { clearInterval(tick); }
  };
}

// ---------- profile ----------
function openPostOverlay(id) {
  const p = store.get(id); if (!p) return;
  const ov = document.createElement("div"); ov.className = "overlay";
  ov.innerHTML = `<header class="topbar"><button class="icon-btn" data-act="back">${ico("back")}</button><div class="title">${p.kind === "reel" ? "Reel" : "Post"}</div></header>
    <div class="inner" style="padding-bottom:40px">${postCard(p)}</div>`;
  document.body.append(ov);
  watchVideos(ov);
  openLayer([ov], () => qsa("video", ov).forEach((v) => vidObserver.unobserve(v)));
}

async function renderProfile(username) {
  document.body.classList.remove("reels-mode");
  const isMe = username === me.username;
  const view = shell(username, `<div class="loader"><div class="spin"></div></div>`, {
    back: !isMe,
    right: isMe ? `<button class="icon-btn" id="signout" aria-label="Sign out">${ico("out")}</button>` : "",
  });
  if (isMe) qs("#signout").onclick = async () => { if (await confirmSheet("Sign out of Crimson?", "Sign out")) sb.auth.signOut(); };

  const { data: prof } = await sb.from("profiles").select("*").eq("username", username).maybeSingle();
  if (!prof) { view.innerHTML = `<div class="empty">${ico("user")}<b>User not found</b></div>`; return; }
  const { data: postsRaw } = await sb.from("post_feed").select("*").eq("author_id", prof.id).order("created_at", { ascending: false }).limit(300);
  const posts = postsRaw || [];
  await sign([prof.avatar_path]);
  await hydrate(posts);
  const likes = posts.reduce((a, p) => a + p.like_count, 0);
  const reels = posts.filter((p) => p.kind === "reel");
  let tab = "all";

  const cell = (p) => `<button class="cell" data-cell="${p.id}">
      ${p.kind === "reel" ? `<video muted playsinline preload="metadata" src="${esc(url(p.media_path))}#t=0.1"></video><span class="badge">${ico("reels")}</span>`
        : `<img src="${esc(url(p.media_path))}" alt="" loading="lazy">`}</button>`;

  view.innerHTML = `
    <div class="profile-top">
      <span class="ring">${avatar(prof, "lg")}</span>
      <div class="stats">
        <div><b>${fmt(posts.length - reels.length)}</b><span>Photos</span></div>
        <div><b>${fmt(reels.length)}</b><span>Reels</span></div>
        <div><b>${fmt(likes)}</b><span>Likes</span></div>
      </div>
    </div>
    <div class="profile-bio"><b>${esc(prof.display_name || prof.username)}${prof.is_admin ? '<span class="admin-tag">OWNER</span>' : ""}</b>${esc(prof.bio || "")}</div>
    ${isMe ? `<div class="profile-actions"><button class="btn" id="edit">Edit profile</button>${me.is_admin ? `<a class="btn" href="#/admin">Members</a>` : ""}</div>` : ""}
    <div class="tabs"><button data-tab="all" class="on" aria-label="All">${ico("grid")}</button><button data-tab="reel" aria-label="Reels">${ico("reels")}</button></div>
    <div class="grid" id="grid"></div>`;
  const grid = qs("#grid", view);
  const draw = () => {
    const list = tab === "reel" ? reels : posts;
    grid.innerHTML = list.length ? list.map(cell).join("") : `<div class="empty" style="grid-column:1/-1">${ico(tab === "reel" ? "reels" : "camera")}No ${tab === "reel" ? "reels" : "posts"} yet</div>`;
  };
  draw();
  qsa("[data-tab]", view).forEach((b) => (b.onclick = () => {
    tab = b.dataset.tab; qsa("[data-tab]", view).forEach((x) => x.classList.toggle("on", x === b)); draw();
  }));
  grid.onclick = (e) => { const c = e.target.closest("[data-cell]"); if (c) openPostOverlay(c.dataset.cell); };
  if (isMe) qs("#edit").onclick = openEditProfile;
}

function openEditProfile() {
  let newAvatar = null;
  const sh = sheet("Edit profile", `<form class="body" id="ef" style="padding-bottom:16px">
      <label style="display:flex;align-items:center;gap:14px;margin-bottom:14px;cursor:pointer">
        <span id="av">${avatar(me, "lg")}</span><span class="link">Change photo</span>
        <input type="file" accept="image/*" hidden id="avf"></label>
      <input class="field" name="display_name" maxlength="60" placeholder="Name" value="${esc(me.display_name || "")}">
      <textarea class="field" name="bio" maxlength="300" placeholder="Bio">${esc(me.bio || "")}</textarea>
      <div class="err"></div>
      <button class="btn primary block">Save</button></form>`);
  qs("#avf", sh).onchange = (e) => {
    newAvatar = e.target.files[0];
    if (newAvatar) qs("#av", sh).innerHTML = `<img class="avatar lg" src="${URL.createObjectURL(newAvatar)}" alt="">`;
  };
  qs("#ef", sh).onsubmit = async (e) => {
    e.preventDefault();
    const btn = qs("button", e.target); btn.disabled = true;
    const f = new FormData(e.target);
    const patch = { display_name: f.get("display_name").trim() || null, bio: f.get("bio").trim() || null };
    try {
      if (newAvatar) {
        const blob = await shrinkImage(newAvatar, 400, 0.9);
        const path = `${me.id}/avatar-${Date.now()}.jpg`;
        const up = await sb.storage.from("media").upload(path, blob, { contentType: "image/jpeg" });
        if (up.error) throw up.error;
        if (me.avatar_path) sb.storage.from("media").remove([me.avatar_path]);
        patch.avatar_path = path;
      }
      const { error } = await sb.from("profiles").update(patch).eq("id", me.id);
      if (error) throw error;
      Object.assign(me, patch);
      await sign([me.avatar_path]);
      closeTopLayer();
      setTimeout(route, 50);
    } catch (ex) { qs(".err", sh).textContent = ex.message; btn.disabled = false; }
  };
}

// ---------- admin ----------
async function renderAdmin() {
  document.body.classList.remove("reels-mode");
  if (!me.is_admin) { location.hash = "#/"; return; }
  const view = shell("Members", `<div class="pad">
    <form class="card" id="add">
      <h2>Add a member</h2>
      <p class="hint">Only you can add people. Give them the email and password you set here.</p>
      <input class="field" name="username" placeholder="Username" autocapitalize="none" required>
      <input class="field" name="email" type="email" placeholder="Email" autocomplete="off" required>
      <input class="field" name="password" type="text" placeholder="Password (8+ characters)" minlength="8" autocomplete="off" required>
      <div class="err"></div>
      <button class="btn primary block">Add member</button>
    </form>
    <div class="card"><h2>Members</h2><div id="list"><div class="loader"><div class="spin"></div></div></div></div>
  </div>`);

  const list = qs("#list", view);
  const load = async () => {
    const { data: rows } = await sb.from("profiles").select("*").order("created_at");
    const data = rows || [];
    await sign(data.map((p) => p.avatar_path));
    list.innerHTML = data.map((p) => `
      <div class="member">
        <a href="#/u/${esc(p.username)}">${avatar(p)}</a>
        <div class="who"><a href="#/u/${esc(p.username)}"><b>${esc(p.username)}</b>${p.is_admin ? '<span class="admin-tag">OWNER</span>' : ""}</a>
          <small>Joined ${new Date(p.created_at).toLocaleDateString()}</small></div>
        ${p.id !== me.id ? `<button class="btn danger" style="padding:7px 12px" data-rm="${p.id}" data-name="${esc(p.username)}">Remove</button>` : ""}
      </div>`).join("");
  };
  load();

  list.onclick = async (e) => {
    const b = e.target.closest("[data-rm]"); if (!b) return;
    if (!(await confirmSheet(`Remove @${b.dataset.name}? Their posts, reels and comments are deleted too.`, "Remove"))) return;
    try { await adminCall({ action: "delete", user_id: b.dataset.rm }); toast("Member removed"); load(); }
    catch (ex) { toast(ex.message); }
  };

  qs("#add", view).onsubmit = async (e) => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.target)), btn = qs("button", e.target), err = qs(".err", e.target);
    btn.disabled = true; err.textContent = "";
    try {
      await adminCall({ action: "create", ...f });
      toast(`@${f.username.trim().toLowerCase()} can sign in now`);
      e.target.reset(); load();
    } catch (ex) { err.textContent = ex.message; }
    finally { btn.disabled = false; }
  };
}

// ---------- router ----------
async function route() {
  while (layers.length) { const l = layers.pop(); l.nodes.forEach((n) => n.remove()); l.onClose?.(); }
  qsa("video").forEach((v) => { vidObserver.unobserve(v); v.pause(); });
  const h = location.hash || "#/";
  const { data: { session } } = await sb.auth.getSession();
  if (!session) return h.startsWith("#/setup") ? renderSetup() : renderSignIn();
  if (!me || me.id !== session.user.id) {
    const { data } = await sb.from("profiles").select("*").eq("id", session.user.id).maybeSingle();
    if (!data) { await sb.auth.signOut(); return renderSignIn("This account was removed."); }
    me = data; await sign([me.avatar_path]);
  }
  const [, seg, arg] = h.split("?")[0].split("/");
  window.scrollTo(0, 0);
  if (seg === "reels") return renderReels();
  if (seg === "new") return renderNew();
  if (seg === "admin") return renderAdmin();
  if (seg === "u" && arg) return renderProfile(decodeURIComponent(arg));
  if (seg === "setup") { location.hash = "#/"; return; }
  return renderHome();
}

window.addEventListener("hashchange", route);
sb.auth.onAuthStateChange((event) => {
  // SIGNED_IN also fires when a token refreshes on tab focus: only re-route on a real change.
  if (event === "SIGNED_OUT") { me = null; setTimeout(route, 0); }
  else if (event === "SIGNED_IN" && !me) setTimeout(route, 0);
});
route();

if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
