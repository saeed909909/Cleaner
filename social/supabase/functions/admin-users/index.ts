// Crimson admin-users: the only way accounts get created.
// Actions:
//   setup  {code, email, username, password}  -> creates the owner (admin) account once, needs the setup code
//   create {email, username, password}        -> admin only
//   delete {user_id}                          -> admin only
import { createClient } from "npm:@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false },
});

async function sha256(text: string) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function createAccount(email: string, username: string, password: string, isAdmin: boolean) {
  email = String(email || "").trim().toLowerCase();
  username = String(username || "").trim().toLowerCase();
  if (!/^\S+@\S+\.\S+$/.test(email)) return json({ error: "Enter a valid email." }, 400);
  if (!/^[a-z0-9_.]{2,30}$/.test(username))
    return json({ error: "Username: 2–30 characters, letters, numbers, _ or ." }, 400);
  if (String(password || "").length < 8) return json({ error: "Password must be at least 8 characters." }, 400);

  const { error: allowErr } = await admin
    .from("allowed_emails")
    .upsert({ email, username, is_admin: isAdmin }, { onConflict: "email" });
  if (allowErr) {
    const taken = allowErr.code === "23505";
    return json({ error: taken ? "That username is taken." : allowErr.message }, 400);
  }
  const { data, error } = await admin.auth.admin.createUser({ email, password, email_confirm: true });
  if (error) {
    await admin.from("allowed_emails").delete().eq("email", email);
    return json({ error: error.message }, 400);
  }
  return json({ ok: true, user_id: data.user.id });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);

  let body: Record<string, string>;
  try {
    body = await req.json();
  } catch {
    return json({ error: "Bad JSON" }, 400);
  }

  if (body.action === "setup") {
    const { count } = await admin.from("profiles").select("id", { count: "exact", head: true });
    if ((count ?? 0) > 0) return json({ error: "The owner account already exists." }, 403);
    const { data: row } = await admin.from("app_setup").select("code_sha256").eq("id", 1).single();
    const given = String(body.code || "").trim().toUpperCase();
    if (!row || (await sha256(given)) !== row.code_sha256) return json({ error: "Wrong setup code." }, 403);
    return createAccount(body.email, body.username, body.password, true);
  }

  // Everything else needs a signed-in admin.
  const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  const { data: who } = await admin.auth.getUser(token);
  if (!who?.user) return json({ error: "Sign in first." }, 401);
  const { data: me } = await admin.from("profiles").select("is_admin").eq("id", who.user.id).single();
  if (!me?.is_admin) return json({ error: "Only the owner can do that." }, 403);

  if (body.action === "create") return createAccount(body.email, body.username, body.password, false);

  if (body.action === "delete") {
    if (body.user_id === who.user.id) return json({ error: "You can't remove yourself." }, 400);
    const { data: u } = await admin.auth.admin.getUserById(body.user_id);
    // Remove their uploaded files, then the account (posts/comments cascade).
    const { data: files } = await admin.storage.from("media").list(body.user_id, { limit: 1000 });
    if (files?.length) await admin.storage.from("media").remove(files.map((f) => `${body.user_id}/${f.name}`));
    const { error } = await admin.auth.admin.deleteUser(body.user_id);
    if (error) return json({ error: error.message }, 400);
    if (u?.user?.email) await admin.from("allowed_emails").delete().eq("email", u.user.email.toLowerCase());
    return json({ ok: true });
  }

  return json({ error: "Unknown action" }, 400);
});
