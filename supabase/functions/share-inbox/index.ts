// Pandora Lunar share inbox Edge Function.
// Status: DEPLOYED as version 1 to the Lunar project (ref dehuwlbcfejuiijbpaao)
// on 12 Dec 2026 (UTC), verify_jwt OFF, after two yes answers from Haven.
// Not type-checked before deploy; Supabase compiled it. The deployed copy has the
// old "DRAFT" header lines; the code is the same.
// Needs migration 0004_share_inbox.sql first.
//
// DEPLOY WITH verify_jwt OFF. The platform JWT check accepts only JWTs, and the
// senders authenticate with their own keys (see below), not with a user JWT.
// Supabase docs, "Authorization headers": publishable and secret keys "are not
// JWTs", so they fail the verify_jwt check.
//
// Every request needs the header x-client-key: the client key of the calling
// program (a row in share_client_keys that is not revoked). Client keys are
// public. They name the program and let Haven turn off one program alone.
//
// Actions (POST, JSON body, field "action"):
//   "key-set"   Lunar. Proof: owner key. Sets the plugin key of a PERMANENT
//               share. The body carries authHash only (see "Keys"), never the
//               plugin key. Replaces an older plugin key and clears the stored
//               export, because the old inbox key encrypted it.
//   "key-clear" Lunar. Proof: owner key. Removes the plugin key and the inbox.
//   "put"       Sender (MemoriaProbe, later TM). Proof: auth token. Stores the
//               encrypted export. An export older than the stored one is not
//               stored (reply "kept": "newer"), so a late resend is harmless.
//   "get"       Lunar. Proof: owner key. Returns the encrypted export, if any.
//
// Keys (the same rule in Lunar and in the sender):
//   pluginKey  = 32 random bytes, made in Lunar's Share frame, shown once as
//                base64url, pasted into the sender's settings.
//   authToken  = HKDF-SHA256(pluginKey, salt empty, info "pandora-lunar inbox auth v1", 32 bytes)
//   inboxKey   = HKDF-SHA256(pluginKey, salt empty, info "pandora-lunar inbox enc v1", 32 bytes)
//   authHash   = SHA-256(authToken), hex. Stored by the server.
//   ciphertext = AES-256-GCM(inboxKey, iv 12 random bytes, export JSON UTF-8),
//                tag appended (WebCrypto layout).
//   The server sees authToken on "put" and authHash on "key-set". It never sees
//   pluginKey or inboxKey, so it cannot decrypt the inbox.
//
// Environment:
//   SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY  (Supabase sets these)
//   RATE_LIMIT_SALT   the same secret as "share" (already set)
//   ALLOWED_ORIGINS   the same value as "share" (already set). Senders that are
//                     not browsers send no Origin; CORS does not apply to them.

import { createClient } from "jsr:@supabase/supabase-js@2";

const MAX_INBOX_BYTES = 1_048_576;       // keep equal to share_inbox_size in 0004
const MAX_BODY_BYTES = 1_500_000;        // base64 of the ciphertext + fields
const UPLOADS_PER_HOUR = 12;             // shared with "share" (same log table)
const CLOCK_SKEW_MS = 5 * 60 * 1000;
const NO_MATCH = "no share with that code and proof";

const db = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  { auth: { persistSession: false } },
);

const allowedOrigins = (Deno.env.get("ALLOWED_ORIGINS") ?? "")
  .split(",").map((s) => s.trim()).filter(Boolean);

// Types ------------------------------------------------------------------------

interface KeySetRequest { action: "key-set"; code: string; ownerKey: string; authHash: string }
interface KeyClearRequest { action: "key-clear"; code: string; ownerKey: string }
interface PutRequest {
  action: "put"; code: string; authToken: string;
  ciphertext: string; iv: string;   // base64
  dataAsOf: string;                 // ISO 8601, the export's "exported" time
}
interface GetRequest { action: "get"; code: string; ownerKey: string }
type AnyRequest = KeySetRequest | KeyClearRequest | PutRequest | GetRequest;

class HttpError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

// Helpers (the same rules as share/index.ts) -------------------------------------

function normalizeCode(raw: string): string {
  return String(raw ?? "").replace(/[^A-Za-z0-9]/g, "").toUpperCase();
}

function fromBase64(s: string, field: string): Uint8Array {
  try {
    const std = String(s).replace(/-/g, "+").replace(/_/g, "/");
    const padded = std + "=".repeat((4 - (std.length % 4)) % 4);
    return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
  } catch {
    throw new HttpError(400, `${field} is not valid base64`);
  }
}

function toByteaHex(bytes: Uint8Array): string {
  return "\\x" + Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function byteaHexToBase64(hex: string): string {
  const h = hex.startsWith("\\x") ? hex.slice(2) : hex;
  let bin = "";
  for (let i = 0; i < h.length; i += 2) bin += String.fromCharCode(parseInt(h.slice(i, i + 2), 16));
  return btoa(bin);
}

async function sha256Hex(data: Uint8Array | string): Promise<string> {
  const input = typeof data === "string" ? new TextEncoder().encode(data) : data;
  const digest = await crypto.subtle.digest("SHA-256", input);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function key32Hash(b64: string, field: string): Promise<string> {
  const bytes = fromBase64(b64, field);
  if (bytes.length !== 32) throw new HttpError(400, `${field} must be 32 bytes`);
  return sha256Hex(bytes);
}

function corsHeaders(origin: string | null): HeadersInit {
  const allow = origin && allowedOrigins.includes(origin) ? origin : "";
  return {
    "Access-Control-Allow-Origin": allow,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "content-type, x-client-key",
    "Vary": "Origin",
  };
}

function json(body: unknown, status: number, origin: string | null): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders(origin), "Content-Type": "application/json" },
  });
}

// Client key -------------------------------------------------------------------
// Returns the program name. A missing, unknown or revoked key gets 401.

async function checkClientKey(req: Request): Promise<string> {
  const raw = req.headers.get("x-client-key");
  if (!raw) throw new HttpError(401, "client key is missing");
  const hash = await key32Hash(raw, "x-client-key");
  const { data, error } = await db.from("share_client_keys")
    .select("name, revoked_at").eq("key_hash", hash).maybeSingle();
  if (error) throw new HttpError(500, "client key check failed");
  if (!data || data.revoked_at) throw new HttpError(401, "client key is not valid");
  return data.name;
}

// Rate limit: the same table and salt as "share", so one address has one budget.

async function checkRateLimit(req: Request): Promise<void> {
  const salt = Deno.env.get("RATE_LIMIT_SALT");
  if (!salt) throw new HttpError(500, "server is not configured");
  const ip = (req.headers.get("x-forwarded-for") ?? "unknown").split(",")[0].trim();
  const clientHash = await sha256Hex(salt + ip);
  const since = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const { count, error } = await db.from("share_upload_log")
    .select("id", { count: "exact", head: true })
    .eq("client_hash", clientHash).gte("at", since);
  if (error) throw new HttpError(500, "rate limit check failed");
  if ((count ?? 0) >= UPLOADS_PER_HOUR) throw new HttpError(429, "too many requests, try again later");
  await db.from("share_upload_log").insert({ client_hash: clientHash });
}

// Lookup: code or alias, permanent shares only ----------------------------------

async function findPermanentShare(code: string) {
  const c = normalizeCode(code);
  if (!/^[A-Z0-9]{1,8}$/.test(c)) return null;
  let { data } = await db.from("shares")
    .select("id, code, owner_key_hash, is_permanent").eq("code", c).maybeSingle();
  if (!data) {
    const { data: alias } = await db.from("share_aliases")
      .select("share_id").eq("alias", c).maybeSingle();
    if (!alias) return null;
    ({ data } = await db.from("shares")
      .select("id, code, owner_key_hash, is_permanent").eq("id", alias.share_id).maybeSingle());
  }
  return data && data.is_permanent ? data : null;
}

async function ownedShare(code: string, ownerKey: string) {
  if (!code || !ownerKey) throw new HttpError(400, "code and ownerKey are required");
  const share = await findPermanentShare(code);
  const hash = await key32Hash(ownerKey, "ownerKey");
  if (!share || !constantTimeEqual(hash, share.owner_key_hash)) throw new HttpError(404, NO_MATCH);
  return share;
}

// Actions ------------------------------------------------------------------------

async function handleKeySet(body: KeySetRequest) {
  const share = await ownedShare(body.code, body.ownerKey);
  if (!/^[0-9a-f]{64}$/.test(body.authHash ?? "")) throw new HttpError(400, "authHash must be 64 hex characters");
  const now = new Date().toISOString();
  const { error } = await db.from("share_inbox").upsert({
    share_id: share.id, auth_hash: body.authHash, key_set_at: now,
    ciphertext: null, iv: null, data_as_of: null, received_at: null, sent_by: null,
  });
  if (error) throw new HttpError(500, "key set failed");
  return { code: share.code, keySetAt: now };
}

async function handleKeyClear(body: KeyClearRequest) {
  const share = await ownedShare(body.code, body.ownerKey);
  const { error } = await db.from("share_inbox").delete().eq("share_id", share.id);
  if (error) throw new HttpError(500, "key clear failed");
  return { code: share.code, cleared: true };
}

async function handlePut(body: PutRequest, sentBy: string) {
  if (!body.code || !body.authToken) throw new HttpError(400, "code and authToken are required");
  const ciphertext = fromBase64(body.ciphertext, "ciphertext");
  const iv = fromBase64(body.iv, "iv");
  if (ciphertext.length > MAX_INBOX_BYTES) throw new HttpError(413, "export is too large");
  if (iv.length !== 12) throw new HttpError(400, "iv must be 12 bytes");
  const asOf = Date.parse(body.dataAsOf);
  if (Number.isNaN(asOf)) throw new HttpError(400, "dataAsOf is not a valid time");
  if (asOf > Date.now() + CLOCK_SKEW_MS) throw new HttpError(400, "dataAsOf is in the future");

  const share = await findPermanentShare(body.code);
  const tokenHash = await key32Hash(body.authToken, "authToken");
  const { data: inbox } = share
    ? await db.from("share_inbox").select("auth_hash, data_as_of").eq("share_id", share.id).maybeSingle()
    : { data: null };
  if (!share || !inbox || !constantTimeEqual(tokenHash, inbox.auth_hash)) throw new HttpError(404, NO_MATCH);

  // A late resend (an older logout export after a newer login export) is not stored.
  if (inbox.data_as_of && Date.parse(inbox.data_as_of) >= asOf) {
    return { code: share.code, kept: "newer", dataAsOf: inbox.data_as_of };
  }

  const now = new Date().toISOString();
  const { error } = await db.from("share_inbox").update({
    ciphertext: toByteaHex(ciphertext), iv: toByteaHex(iv),
    data_as_of: new Date(asOf).toISOString(), received_at: now, sent_by: sentBy,
  }).eq("share_id", share.id);
  if (error) throw new HttpError(500, "put failed");
  return { code: share.code, kept: "this", dataAsOf: new Date(asOf).toISOString(), receivedAt: now };
}

async function handleGet(body: GetRequest) {
  const share = await ownedShare(body.code, body.ownerKey);
  const { data, error } = await db.from("share_inbox")
    .select("key_set_at, ciphertext, iv, data_as_of, received_at, sent_by, format_version")
    .eq("share_id", share.id).maybeSingle();
  if (error) throw new HttpError(500, "get failed");
  if (!data) return { code: share.code, hasKey: false, export: null };
  return {
    code: share.code, hasKey: true, keySetAt: data.key_set_at,
    export: data.ciphertext ? {
      ciphertext: byteaHexToBase64(data.ciphertext), iv: byteaHexToBase64(data.iv),
      dataAsOf: data.data_as_of, receivedAt: data.received_at, sentBy: data.sent_by,
      formatVersion: data.format_version,
    } : null,
  };
}

// Entry point ------------------------------------------------------------------------

Deno.serve(async (req) => {
  const origin = req.headers.get("origin");
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(origin) });
  if (req.method !== "POST") return json({ error: "use POST" }, 405, origin);

  try {
    const length = Number(req.headers.get("content-length") ?? "0");
    if (length > MAX_BODY_BYTES) throw new HttpError(413, "request is too large");
    const text = await req.text();
    if (text.length > MAX_BODY_BYTES) throw new HttpError(413, "request is too large");
    let body: AnyRequest;
    try { body = JSON.parse(text); } catch { throw new HttpError(400, "body is not valid JSON"); }

    const program = await checkClientKey(req);
    await checkRateLimit(req);

    if (body.action === "key-set") return json(await handleKeySet(body), 200, origin);
    if (body.action === "key-clear") return json(await handleKeyClear(body), 200, origin);
    if (body.action === "put") return json(await handlePut(body, program), 200, origin);
    if (body.action === "get") return json(await handleGet(body), 200, origin);
    throw new HttpError(400, "unknown action");
  } catch (err) {
    if (err instanceof HttpError) return json({ error: err.message }, err.status, origin);
    console.error(err);
    return json({ error: "server error" }, 500, origin);
  }
});
