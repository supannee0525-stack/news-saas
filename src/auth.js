"use strict";

const crypto = require("node:crypto");

const config = require("./config");
const { getDb, nowIso } = require("./db");
const { verifyJwt } = require("./jwt");

let oidcConfigPromise = null;

function randomToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString("base64url");
}

function hashToken(token) {
  return crypto.createHash("sha256").update(String(token)).digest("hex");
}

function codeChallengeOf(verifier) {
  return crypto.createHash("sha256").update(verifier).digest("base64url");
}

function getOidcConfig() {
  if (!config.logto.configured) return Promise.reject(new Error("logto_not_configured"));
  if (oidcConfigPromise) return oidcConfigPromise;

  oidcConfigPromise = (async () => {
    const url = `${config.logto.endpoint}/oidc/.well-known/openid-configuration`;
    const response = await fetch(url, { headers: { accept: "application/json" } });
    if (!response.ok) throw new Error(`oidc_discovery_failed_${response.status}`);
    return response.json();
  })().catch((error) => {
    oidcConfigPromise = null;
    throw error;
  });

  return oidcConfigPromise;
}

function pruneExpired() {
  const db = getDb();
  const now = nowIso();
  db.prepare("DELETE FROM auth_states WHERE expires_at < ?").run(now);
  db.prepare("DELETE FROM sessions WHERE expires_at < ?").run(now);
}

async function startLogin(redirectTo) {
  const oidc = await getOidcConfig();
  const db = getDb();
  const state = randomToken(24);
  const codeVerifier = randomToken(48);
  const nonce = randomToken(16);
  const createdAt = Date.now();

  pruneExpired();
  db.prepare(
    `INSERT INTO auth_states (state, code_verifier, nonce, redirect_to, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(
    state,
    codeVerifier,
    nonce,
    redirectTo || "/",
    new Date(createdAt).toISOString(),
    new Date(createdAt + config.authStateTtlMs).toISOString()
  );

  const url = new URL(oidc.authorization_endpoint);
  url.searchParams.set("client_id", config.logto.appId);
  url.searchParams.set("redirect_uri", config.callbackUrl);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", config.logto.scope);
  url.searchParams.set("state", state);
  url.searchParams.set("nonce", nonce);
  url.searchParams.set("code_challenge", codeChallengeOf(codeVerifier));
  url.searchParams.set("code_challenge_method", "S256");

  return url.toString();
}

async function exchangeCode(code, codeVerifier) {
  const oidc = await getOidcConfig();
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: config.callbackUrl,
    client_id: config.logto.appId,
    code_verifier: codeVerifier
  });

  const basic = Buffer.from(`${config.logto.appId}:${config.logto.appSecret}`).toString("base64");
  const response = await fetch(oidc.token_endpoint, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      authorization: `Basic ${basic}`
    },
    body
  });

  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`token_exchange_failed_${response.status}_${payload.error || ""}`);
  return payload;
}

function upsertUser(claims) {
  const db = getDb();
  const now = nowIso();
  const id = String(claims.sub);
  const email = claims.email ? String(claims.email) : null;
  const name = claims.name || claims.username || email || "ผู้ใช้งาน";
  const picture = claims.picture ? String(claims.picture) : null;

  db.prepare(
    `INSERT INTO users (id, email, name, picture, created_at, last_login_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       email = excluded.email,
       name = excluded.name,
       picture = excluded.picture,
       last_login_at = excluded.last_login_at`
  ).run(id, email, name, picture, now, now);

  return db.prepare("SELECT * FROM users WHERE id = ?").get(id);
}

function createSession(userId) {
  const db = getDb();
  const token = randomToken(32);
  const expiresAt = new Date(Date.now() + config.sessionTtlMs).toISOString();
  const firstOrg = db
    .prepare("SELECT org_id FROM memberships WHERE user_id = ? ORDER BY created_at LIMIT 1")
    .get(userId);

  db.prepare(
    `INSERT INTO sessions (id, user_id, active_org_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?)`
  ).run(hashToken(token), userId, firstOrg ? firstOrg.org_id : null, nowIso(), expiresAt);

  return { token, expiresAt };
}

async function completeLogin(code, state) {
  const db = getDb();
  const row = db.prepare("SELECT * FROM auth_states WHERE state = ?").get(state);
  if (!row) throw new Error("auth_state_unknown");
  db.prepare("DELETE FROM auth_states WHERE state = ?").run(state);
  if (new Date(row.expires_at).getTime() < Date.now()) throw new Error("auth_state_expired");

  const tokens = await exchangeCode(code, row.code_verifier);
  if (!tokens.id_token) throw new Error("id_token_missing");

  const oidc = await getOidcConfig();
  const claims = await verifyJwt(tokens.id_token, {
    jwksUri: oidc.jwks_uri,
    issuer: oidc.issuer,
    audience: config.logto.appId,
    nonce: row.nonce
  });

  const user = upsertUser(claims);
  const session = createSession(user.id);
  return { user, session, redirectTo: row.redirect_to || "/" };
}

function getSessionByToken(token) {
  if (!token) return null;
  const db = getDb();
  const session = db.prepare("SELECT * FROM sessions WHERE id = ?").get(hashToken(token));
  if (!session) return null;
  if (new Date(session.expires_at).getTime() < Date.now()) {
    db.prepare("DELETE FROM sessions WHERE id = ?").run(session.id);
    return null;
  }
  const user = db.prepare("SELECT * FROM users WHERE id = ?").get(session.user_id);
  if (!user) return null;
  return { session, user };
}

function destroySession(token) {
  if (!token) return;
  getDb().prepare("DELETE FROM sessions WHERE id = ?").run(hashToken(token));
}

function setActiveOrg(sessionId, orgId) {
  getDb().prepare("UPDATE sessions SET active_org_id = ? WHERE id = ?").run(orgId, sessionId);
}

async function buildLogoutUrl() {
  const oidc = await getOidcConfig();
  if (!oidc.end_session_endpoint) return `${config.baseUrl}/`;
  const url = new URL(oidc.end_session_endpoint);
  url.searchParams.set("client_id", config.logto.appId);
  url.searchParams.set("post_logout_redirect_uri", `${config.baseUrl}/`);
  return url.toString();
}

module.exports = {
  buildLogoutUrl,
  completeLogin,
  createSession,
  destroySession,
  getSessionByToken,
  hashToken,
  setActiveOrg,
  startLogin,
  upsertUser
};
