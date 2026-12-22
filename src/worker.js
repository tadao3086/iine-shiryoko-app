// いいね資料庫 — Cloudflare Worker
// 画面(public/index.html)は静的ファイル。/api/* と画面のHTMLだけこのWorkerを通る。
// 投稿と設定は D1(DB)、画像は Workers KV(IMAGES) に保存する。
// 注意: このファイルからは関数以外を export しない(Cloudflareで起動しなくなる)。

const VERSION = "1.4.0";
const COOKIE = "iine_sess";
const DAYS = 30;
const MAX_IMG = 5 * 1024 * 1024;
const MAX_JSON = 200 * 1024;

const json = (data, status = 200, extra = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...extra },
  });

// 前後の空白・改行を外し、全角英数を半角にそろえて比べる
const norm = (s) => String(s ?? "").normalize("NFKC").replace(/[\s\u200b\ufeff]+$/u, "").replace(/^[\s\u200b\ufeff]+/u, "");

async function hmac(secret, text) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode("iine:" + secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(text));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function sameText(a, b) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

function readCookie(req, name) {
  const c = req.headers.get("cookie") || "";
  for (const part of c.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return "";
}

async function loggedIn(req, env) {
  const pw = norm(env.APP_PASSWORD);
  if (!pw) return false;
  const [exp, sig] = readCookie(req, COOKIE).split(".");
  if (!exp || !sig || !/^\d+$/.test(exp) || Number(exp) < Date.now()) return false;
  return sameText(sig, await hmac(pw, exp));
}

let ready = false;
async function setup(env) {
  if (ready) return;
  await env.DB.batch([
    env.DB.prepare("CREATE TABLE IF NOT EXISTS likes (id TEXT PRIMARY KEY, data TEXT NOT NULL, added_at TEXT)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, data TEXT NOT NULL)"),
  ]);
  ready = true;
}

async function readJson(req) {
  const t = await req.text();
  if (t.length > MAX_JSON) throw new Error("too big");
  return JSON.parse(t);
}

// ---- コースの判定(配布用だけ)。配布用でパスワードを決めていないときは「手軽コース」=保存は使う人の端末の中だけ
const isLite = (env) => env.EDITION === "app" && !norm(env.APP_PASSWORD);

// ---- 記事のリンクから、タイトル・書いた人・日付・見出し画像を読み取る
const MAX_HTML = 1500 * 1024;
const LITE_PAGES = /^(?:note\.com|(?:[a-z0-9-]+\.)?substack\.com)$/;
const LITE_IMAGES = /^(?:assets\.st-note\.com|d2l930y2yx77uc\.cloudfront\.net|substackcdn\.com|substack-post-media\.s3\.amazonaws\.com)$/;

// 公開されているWebページだけを許す(数字の住所・社内用の名前・ポート指定は開かない)
function publicUrl(u, allow) {
  let x;
  try { x = new URL(String(u)); } catch (e) { return null; }
  const h = x.hostname.toLowerCase();
  if (x.protocol !== "https:" || x.port || x.username || x.password) return null;
  if (!/^(?:[a-z0-9_-]+\.)+[a-z][a-z0-9-]*$/.test(h) || /\.(?:local|localhost|internal|lan|home|arpa|test|invalid)$/.test(h)) return null;
  if (allow && !allow.test(h)) return null;
  return x;
}

async function getPublic(u, allow, accept) {
  let x = publicUrl(u, allow);
  for (let i = 0; x && i < 4; i++) {
    const r = await fetch(x.href, {
      redirect: "manual",
      signal: AbortSignal.timeout(8000),
      headers: { accept, "accept-language": "ja,en;q=0.7", "user-agent": "Mozilla/5.0 (compatible; iine-shiryoko; link preview)" },
    });
    if (r.status >= 300 && r.status < 400 && r.headers.get("location")) {
      if (r.body) await r.body.cancel();
      let next;
      try { next = new URL(r.headers.get("location"), x).href; } catch (e) { return null; }
      x = publicUrl(next, allow);
      continue;
    }
    return r.ok ? r : null;
  }
  return null;
}

async function readUpTo(r, max, cut) {
  if (!r.body) return new Uint8Array();
  const reader = r.body.getReader();
  const parts = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    n += value.byteLength;
    if (n > max) { await reader.cancel(); if (!cut) return null; break; }
  }
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.byteLength; }
  return out;
}

const ENT = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
const codePoint = (n) => { try { return String.fromCodePoint(n); } catch (e) { return ""; } };
const unent = (s) => String(s || "").replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|([a-z]+));/gi, (w, h, d, n) => (h ? codePoint(parseInt(h, 16)) : d ? codePoint(Number(d)) : ENT[n.toLowerCase()] ?? w));
const tidy = (s, n) => String(s || "").replace(/\s+/g, " ").trim().slice(0, n);
const isoDate = (s) => { const d = new Date(s || ""); return isNaN(d) ? "" : d.toISOString(); };

function readMeta(html) {
  const m = {};
  for (const t of html.match(/<meta\b[^>]*>/gi) || []) {
    const at = {};
    for (const a of t.matchAll(/([a-z:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) at[a[1].toLowerCase()] = a[2] ?? a[3];
    const k = (at.property || at.name || "").toLowerCase();
    if (k && at.content && !(k in m)) m[k] = unent(at.content);
  }
  let ld = {};
  for (const t of html.matchAll(/<script\b[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const j = JSON.parse(t[1]);
      const list = (Array.isArray(j) ? j : [j]).flatMap((v) => (v && Array.isArray(v["@graph"]) ? v["@graph"] : [v]));
      const hit = list.find((v) => v && (v.headline || v.datePublished));
      if (hit) { ld = hit; break; }
    } catch (e) {}
  }
  const au = Array.isArray(ld.author) ? ld.author[0] : ld.author;
  const title = m["og:title"] || m["twitter:title"] || ld.headline || unent((html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1]);
  const metaAuthor = /^https?:/i.test(m["article:author"] || "") ? "" : m["article:author"];
  return {
    title,
    author: (au && (typeof au === "string" ? au : au.name)) || m.author || metaAuthor || m["og:site_name"] || "",
    date: ld.datePublished || m["article:published_time"] || "",
    image: m["og:image"] || m["og:image:url"] || m["twitter:image"] || "",
  };
}

function decodePage(buf, type) {
  const head = new TextDecoder("latin1").decode(buf.subarray(0, 4096));
  const cs = (/charset=["']?([\w-]+)/i.exec(type || "") || /charset=["']?([\w-]+)/i.exec(head) || [])[1] || "utf-8";
  try { return new TextDecoder(cs).decode(buf); } catch (e) { return new TextDecoder().decode(buf); }
}

// Xの投稿は、公式の埋め込み用の窓口(oEmbed)から本文と名前を読む。画像はここでは届かない
const X_EMBED = /^publish\.(?:x|twitter)\.com$/;
async function xInfo(u) {
  const m = String(u).match(/^https:\/\/(?:x|twitter)\.com\/([A-Za-z0-9_]{1,15})\/status\/(\d{5,25})$/);
  if (!m) return null;
  const q = new URLSearchParams({ url: `https://x.com/${m[1]}/status/${m[2]}`, omit_script: "1", hide_thread: "1", dnt: "1" });
  const r = await getPublic("https://publish.x.com/oembed?" + q, X_EMBED, "application/json");
  const b = r && (await readUpTo(r, MAX_HTML, false));
  if (!b) return null;
  const d = JSON.parse(new TextDecoder().decode(b));
  const body = (/<p\b[^>]*>([\s\S]*?)<\/p>/i.exec(d.html || "") || [])[1] || "";
  const all = unent(body.replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]*>/g, ""));
  const media = /pic\.(?:x|twitter)\.com\/\w+/.test(all);
  const text = all.replace(/\s*pic\.(?:x|twitter)\.com\/\w+/g, "").replace(/\n[ \t]+/g, "\n").trim().slice(0, 30000);
  const author = tidy(d.author_name, 80);
  if (!text && !author) return null;
  return { title: "", text, author, date: "", image: "", media, cut: [...text].reduce((n, c) => n + (c.codePointAt(0) > 255 ? 2 : 1), 0) >= 240 };
}

async function linkInfo(u, allow) {
  if (/^https:\/\/(?:x|twitter)\.com\//.test(u)) return xInfo(u);
  const x = publicUrl(u, allow);
  if (!x) return null;
  let v = null;
  // note は公開の窓口のほうが確実。だめならページから読む
  const nk = x.hostname === "note.com" && x.pathname.match(/\/n\/(n[a-z0-9]{6,20})/);
  if (nk) {
    try {
      const r = await getPublic("https://note.com/api/v3/notes/" + nk[1], allow, "application/json");
      const b = r && (await readUpTo(r, MAX_HTML, false));
      const d = b && JSON.parse(new TextDecoder().decode(b)).data;
      if (d && d.name) v = { title: d.name, author: d.user?.nickname || "", date: d.publish_at || "", image: d.eyecatch || "" };
    } catch (e) {}
  }
  if (!v) {
    const r = await getPublic(x.href, allow, "text/html");
    if (!r || !/html/i.test(r.headers.get("content-type") || "")) return null;
    v = readMeta(decodePage(await readUpTo(r, MAX_HTML, true), r.headers.get("content-type")));
  }
  let title = tidy(v.title, 200);
  const author = tidy(v.author, 80);
  if (author) for (const sep of ["｜", " | ", " - "]) if (title.endsWith(sep + author)) title = title.slice(0, -(sep + author).length).trim();
  let image = "";
  try { image = v.image ? new URL(v.image, x).href : ""; } catch (e) {}
  return { title, author, date: isoDate(v.date), image: publicUrl(image) ? image : "" };
}

async function handleLink(req, env, p) {
  // ほかのサイトの画面から勝手に使われないようにする
  const origin = req.headers.get("origin");
  if (req.headers.get("x-iine") !== "1" || (origin && origin !== new URL(req.url).origin)) return json({ error: "forbidden" }, 403);
  const lite = isLite(env);
  let u = "";
  try { u = String((await readJson(req)).url || "").slice(0, 2000); } catch (e) {}
  try {
    if (p === "/api/link") {
      const v = await linkInfo(u, lite ? LITE_PAGES : null);
      return v && (v.title || v.text || v.author) ? json(v) : json({ error: "読み取れませんでした" }, 422);
    }
    const r = await getPublic(u, lite ? LITE_IMAGES : null, "image/*");
    const type = ((r && r.headers.get("content-type")) || "").split(";")[0].toLowerCase();
    if (!/^image\/(?:jpeg|png|webp|gif|avif)$/.test(type)) return json({ error: "画像を読み取れませんでした" }, 422);
    const b = await readUpTo(r, MAX_IMG, false);
    if (!b || !b.byteLength) return json({ error: "画像を読み取れませんでした" }, 422);
    return new Response(b, { headers: { "content-type": type, "cache-control": "no-store", "x-content-type-options": "nosniff" } });
  } catch (e) {
    return json({ error: "読み取れませんでした" }, 422);
  }
}

// ---- パスワードの当てずっぽう対策: 同じ場所から5回まちがえると15分ロック
const TRIES = 5;
const LOCK_MS = 15 * 60e3;
async function tryKey(req) {
  return "try:" + (await hmac("ip", req.headers.get("cf-connecting-ip") || "local")).slice(0, 24);
}
async function readTry(env, key) {
  const row = await env.DB.prepare("SELECT data FROM meta WHERE key = ?1").bind(key).first();
  const v = row ? JSON.parse(row.data) : null;
  return v && Date.now() - v.at < LOCK_MS ? v : { n: 0, at: 0 };
}

const okId = (id) => /^[A-Za-z0-9_-]{1,40}$/.test(id);

async function handleApi(req, env, url) {
  const p = url.pathname;
  const m = req.method;

  if (p === "/api/version") return json({ version: VERSION, edition: env.EDITION === "app" ? "app" : "own", mode: isLite(env) ? "lite" : "server" });

  if ((p === "/api/link" || p === "/api/link-image") && m === "POST") {
    if (!isLite(env) && !(await loggedIn(req, env))) return json({ error: "login" }, 401);
    return handleLink(req, env, p);
  }
  // 手軽コースでは、これより下(ログイン・保存)の入口をすべて閉じる
  if (isLite(env)) return json({ error: "手軽コースでは、サーバーに保存しません" }, 404);

  if (p === "/api/login" && m === "POST") {
    const pw = norm(env.APP_PASSWORD);
    if (!pw) return json({ error: "パスワードがまだCloudflareに登録されていません（APP_PASSWORD）" }, 500);
    let body = {};
    try { body = await readJson(req); } catch (e) {}
    await setup(env);
    const key = await tryKey(req);
    const t = await readTry(env, key);
    if (t.n >= TRIES) return json({ error: `まちがいが続いたため、ロック中です。${Math.max(1, Math.ceil((t.at + LOCK_MS - Date.now()) / 60e3))}分ほど待ってから、もう一度入れてください` }, 429);
    if (!sameText(norm(body.password), pw)) {
      await env.DB.prepare("INSERT INTO meta (key, data) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET data = excluded.data")
        .bind(key, JSON.stringify({ n: t.n + 1, at: Date.now() })).run();
      return json({ error: t.n + 1 >= TRIES ? "パスワードが5回ちがったため、15分ロックします" : "パスワードがちがいます" }, 401);
    }
    if (t.n) await env.DB.prepare("DELETE FROM meta WHERE key = ?1").bind(key).run();
    const exp = String(Date.now() + DAYS * 864e5);
    const val = exp + "." + (await hmac(pw, exp));
    return json({ ok: true }, 200, {
      "set-cookie": `${COOKIE}=${val}; Path=/; Max-Age=${DAYS * 86400}; HttpOnly; Secure; SameSite=Lax`,
    });
  }
  if (p === "/api/logout" && m === "POST") {
    return json({ ok: true }, 200, { "set-cookie": `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax` });
  }

  if (!(await loggedIn(req, env))) return json({ error: "login" }, 401);
  await setup(env);

  if (p === "/api/all" && m === "GET") {
    const rows = await env.DB.prepare("SELECT data FROM likes ORDER BY added_at DESC").all();
    const st = await env.DB.prepare("SELECT data FROM meta WHERE key = 'settings'").first();
    return json({ likes: rows.results.map((r) => JSON.parse(r.data)), settings: st ? JSON.parse(st.data) : null });
  }

  if (p === "/api/settings" && m === "PUT") {
    const v = await readJson(req);
    const themes = Array.isArray(v.themes) ? v.themes.map((t) => String(t).slice(0, 40)).filter(Boolean).slice(0, 100) : [];
    await env.DB.prepare("INSERT INTO meta (key, data) VALUES ('settings', ?1) ON CONFLICT(key) DO UPDATE SET data = excluded.data")
      .bind(JSON.stringify({ ...v, themes })).run();
    return json({ ok: true });
  }

  const lm = p.match(/^\/api\/likes\/([^/]+)$/);
  if (lm) {
    const id = decodeURIComponent(lm[1]);
    if (!okId(id)) return json({ error: "bad id" }, 400);
    if (m === "PUT") {
      const rec = await readJson(req);
      rec.postId = id;
      await env.DB.prepare("INSERT INTO likes (id, data, added_at) VALUES (?1, ?2, ?3) ON CONFLICT(id) DO UPDATE SET data = excluded.data")
        .bind(id, JSON.stringify(rec), rec.addedAt || new Date().toISOString()).run();
      return json({ ok: true });
    }
    if (m === "PATCH") {
      const row = await env.DB.prepare("SELECT data FROM likes WHERE id = ?1").bind(id).first();
      if (!row) return json({ error: "この投稿は見つかりません" }, 404);
      const upd = await readJson(req);
      const rec = { ...JSON.parse(row.data) };
      for (const k of ["purposes", "themes", "hold", "memo", "editedByUser"]) if (k in upd) rec[k] = upd[k];
      if ("title" in upd) rec.title = String(upd.title || "").slice(0, 200);
      if ("url" in upd && (upd.url === "" || (/^https:\/\/[^\s<>"']+$/i.test(String(upd.url)) && String(upd.url).length <= 2000))) rec.url = String(upd.url);
      let removed = [];
      const ckIds = (r) => (r.checks || []).flatMap((c) => (c.images || []).map((i) => String(i.id || ""))).filter(okId);
      if (Array.isArray(upd.checks)) {
        const before = ckIds(rec);
        rec.checks = upd.checks.slice(0, 200).map((c) => ({
          id: okId(String(c && c.id || "")) ? String(c.id) : "c" + crypto.randomUUID().replace(/-/g, "").slice(0, 12),
          date: /^\d{4}-\d{2}-\d{2}$/.test(String(c && c.date || "")) ? String(c.date) : new Date().toISOString().slice(0, 10),
          text: String(c && c.text || "").slice(0, 10000),
          images: (Array.isArray(c && c.images) ? c.images : []).map((i) => String(i && i.id || "")).filter(okId).slice(0, 4).map((i) => ({ id: i, url: "/api/img/" + i })),
          urls: (Array.isArray(c && c.urls) ? c.urls : []).map((u) => String(u).trim()).filter((u) => /^https?:\/\/[^\s<>"']+$/i.test(u) && u.length <= 1000).slice(0, 30),
          createdAt: String(c && c.createdAt || new Date().toISOString()).slice(0, 40),
        }));
        const keep = new Set(ckIds(rec));
        removed.push(...before.filter((i) => !keep.has(i)));
      }
      if (Array.isArray(upd.images)) {
        const imgs = upd.images
          .map((i) => String(i && i.id || ""))
          .filter(okId)
          .slice(0, 4)
          .map((i) => ({ id: i, url: "/api/img/" + i }));
        const keep = new Set(imgs.map((i) => i.id));
        removed.push(...(rec.images || []).map((i) => String(i.id || "")).filter((i) => okId(i) && !keep.has(i)));
        rec.images = imgs;
      }
      await env.DB.prepare("UPDATE likes SET data = ?2 WHERE id = ?1").bind(id, JSON.stringify(rec)).run();
      for (const i of removed) await env.IMAGES.delete("img:" + i);
      return json({ ok: true });
    }
    if (m === "DELETE") {
      const row = await env.DB.prepare("SELECT data FROM likes WHERE id = ?1").bind(id).first();
      if (row) {
        const rec = JSON.parse(row.data);
        const all = [...(rec.images || []), ...(rec.checks || []).flatMap((c) => c.images || [])];
        for (const im of all) if (okId(String(im.id || ""))) await env.IMAGES.delete("img:" + im.id);
        await env.DB.prepare("DELETE FROM likes WHERE id = ?1").bind(id).run();
      }
      return json({ ok: true });
    }
  }

  if (p === "/api/img" && m === "POST") {
    const type = (req.headers.get("content-type") || "image/jpeg").split(";")[0];
    if (!type.startsWith("image/")) return json({ error: "画像ではありません" }, 400);
    const buf = await req.arrayBuffer();
    if (!buf.byteLength) return json({ error: "画像が空です" }, 400);
    if (buf.byteLength > MAX_IMG) return json({ error: "画像が大きすぎます" }, 413);
    const id = crypto.randomUUID().replace(/-/g, "");
    await env.IMAGES.put("img:" + id, buf, { metadata: { type } });
    return json({ id });
  }

  const im = p.match(/^\/api\/img\/([A-Za-z0-9_-]{1,40})$/);
  if (im && m === "GET") {
    const r = await env.IMAGES.getWithMetadata("img:" + im[1], { type: "arrayBuffer" });
    if (!r.value) return new Response("not found", { status: 404 });
    return new Response(r.value, {
      headers: { "content-type": r.metadata?.type || "image/jpeg", "cache-control": "private, max-age=31536000, immutable" },
    });
  }

  return json({ error: "not found" }, 404);
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname.startsWith("/api/")) {
      try {
        return await handleApi(req, env, url);
      } catch (e) {
        return json({ error: "サーバーでエラーが起きました: " + (e && e.message ? e.message : String(e)) }, 500);
      }
    }
    // 画面のHTMLは毎回サーバーに確かめさせる(古い画面のままにならないように)
    const res = await env.ASSETS.fetch(req);
    const out = new Response(res.body, res);
    if ((out.headers.get("content-type") || "").includes("text/html")) out.headers.set("cache-control", "no-cache");
    return out;
  },
};
