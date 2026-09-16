"use strict";

const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");

const config = require("./src/config");
const auth = require("./src/auth");
const line = require("./src/line");
const tenants = require("./src/tenants");
const assessments = require("./src/assessments");
const patients = require("./src/patients");
const { getDb, nowIso } = require("./src/db");
const news = require("./public/app.js");
const { buildCookie, clientIp, parseCookies, readBody, readJson, redirect, sendJson, setCookie } = require("./src/http-util");

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".webmanifest": "application/manifest+json",
  ".wasm": "application/wasm",
  ".gz": "application/gzip",
  ".traineddata": "application/octet-stream"
};

const rateBuckets = new Map();

function checkRateLimit(req, bucketName, maxPerMinute) {
  const key = `${bucketName}:${clientIp(req)}`;
  const now = Date.now();
  const bucket = rateBuckets.get(key) || { startedAt: now, count: 0 };
  if (now - bucket.startedAt > 60 * 1000) {
    bucket.startedAt = now;
    bucket.count = 0;
  }
  bucket.count += 1;
  rateBuckets.set(key, bucket);
  return bucket.count <= maxPerMinute;
}

function securityHeaders(res) {
  res.setHeader("x-content-type-options", "nosniff");
  res.setHeader("referrer-policy", "same-origin");
  res.setHeader("x-frame-options", "DENY");
}

function getContext(req) {
  const cookies = parseCookies(req);
  const token = cookies[config.cookieName];
  const context = auth.getSessionByToken(token);
  return context ? { ...context, token } : null;
}

function requireSession(req, res) {
  const context = getContext(req);
  if (!context) {
    sendJson(res, 401, { ok: false, error: "not_authenticated" });
    return null;
  }
  return context;
}

function requireOrg(context, res, minimumRole = "member") {
  const orgId = context.session.active_org_id;
  if (!orgId) {
    sendJson(res, 409, { ok: false, error: "no_active_org" });
    return null;
  }
  const membership = tenants.getMembership(orgId, context.user.id);
  if (!membership) {
    sendJson(res, 403, { ok: false, error: "not_a_member" });
    return null;
  }
  if (!tenants.hasRole(membership, minimumRole)) {
    sendJson(res, 403, { ok: false, error: "insufficient_role" });
    return null;
  }
  return { orgId, membership };
}

function serveStatic(req, res, pathname) {
  const relative = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  const filePath = path.resolve(config.publicDir, relative);

  if (filePath !== config.publicDir && !filePath.startsWith(config.publicDir + path.sep)) {
    sendJson(res, 404, { ok: false, error: "not_found" });
    return;
  }

  fs.readFile(filePath, (error, data) => {
    if (error) {
      sendJson(res, 404, { ok: false, error: "not_found" });
      return;
    }
    const type = MIME_TYPES[path.extname(filePath)] || "application/octet-stream";
    res.writeHead(200, {
      "content-type": type,
      "cache-control": relative === "index.html" ? "no-store" : "public, max-age=300"
    });
    res.end(data);
  });
}

async function handleLogin(req, res, url) {
  if (!config.logto.configured) {
    sendJson(res, 503, { ok: false, error: "logto_not_configured" });
    return;
  }
  if (!checkRateLimit(req, "login", 30)) {
    sendJson(res, 429, { ok: false, error: "rate_limited" });
    return;
  }

  try {
    const target = await auth.startLogin(url.searchParams.get("redirect_to") || "/");
    redirect(res, target);
  } catch (error) {
    console.error("login_failed", error);
    sendJson(res, 502, { ok: false, error: "login_failed" });
  }
}

async function handleCallback(req, res, url) {
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");

  if (!code || !state) {
    sendJson(res, 400, { ok: false, error: "missing_code_or_state" });
    return;
  }

  try {
    const { session } = await auth.completeLogin(code, state);
    setCookie(res, buildCookie(config.cookieName, session.token, { expires: session.expiresAt }));
    redirect(res, `${config.baseUrl}/`);
  } catch (error) {
    console.error("callback_failed", error);
    sendJson(res, 401, { ok: false, error: "login_failed" });
  }
}

async function handleLogout(req, res) {
  const context = getContext(req);
  if (context) auth.destroySession(context.token);
  setCookie(res, buildCookie(config.cookieName, "", { maxAgeMs: 0 }));

  try {
    redirect(res, await auth.buildLogoutUrl());
  } catch (error) {
    redirect(res, `${config.baseUrl}/`);
  }
}

function handleMe(req, res, context) {
  const orgs = tenants.listOrgsForUser(context.user.id);
  const activeOrgId = context.session.active_org_id;
  const active = orgs.find((org) => org.id === activeOrgId) || null;

  sendJson(res, 200, {
    ok: true,
    user: {
      id: context.user.id,
      name: context.user.name,
      email: context.user.email,
      picture: context.user.picture
    },
    organizations: orgs,
    activeOrg: active,
    settings: active && tenants.hasRole(active, "admin") ? tenants.publicSettings(active.id) : null
  });
}

async function handleCreateOrg(req, res, context) {
  const body = await readJson(req);
  const org = tenants.createOrg(context.user.id, body.name);
  auth.setActiveOrg(context.session.id, org.id);
  sendJson(res, 201, { ok: true, organization: org });
}

async function handleSwitchOrg(req, res, context) {
  const body = await readJson(req);
  const membership = tenants.getMembership(body.orgId, context.user.id);
  if (!membership) {
    sendJson(res, 403, { ok: false, error: "not_a_member" });
    return;
  }
  auth.setActiveOrg(context.session.id, body.orgId);
  sendJson(res, 200, { ok: true, activeOrgId: body.orgId });
}

async function handleCreateAssessment(req, res, context) {
  const scope = requireOrg(context, res, "member");
  if (!scope) return;
  if (!checkRateLimit(req, "assessment", 60)) {
    sendJson(res, 429, { ok: false, error: "rate_limited" });
    return;
  }

  const body = await readJson(req);
  let created;
  try {
    created = assessments.createAssessment({
      orgId: scope.orgId,
      user: context.user,
      membership: scope.membership,
      input: body.input || body
    });
  } catch (error) {
    if (error.message === "assessment_incomplete") {
      sendJson(res, 400, { ok: false, error: "assessment_incomplete", details: error.details });
      return;
    }
    throw error;
  }

  const { record, result, alertPayload } = created;

  if (record.hn) {
    try {
      patients.savePatient(scope.orgId, context.user.id, {
        hn: record.hn,
        name: record.patient_name,
        gestAge: record.gest_age,
        birthDate: body.birthDate
      });
    } catch (error) {
      // Remembering the patient is a convenience; never fail a saved assessment over it.
      console.warn("patient_save_failed", error.message);
    }
  }

  const shouldAlert = news.shouldShowLocalAlert(result);
  let alert = { sent: false, reason: "not_required" };

  if (shouldAlert) {
    const settings = tenants.getSettings(scope.orgId);
    try {
      alert = await line.sendAlert(scope.orgId, settings, alertPayload);
    } catch (error) {
      console.error("line_alert_failed", error);
      alert = { sent: false, reason: "line_send_failed" };
    }
  }

  assessments.setAlertStatus(record.id, alert.sent ? "sent" : alert.reason);
  sendJson(res, 201, {
    ok: true,
    assessment: assessments.getAssessment(scope.orgId, record.id),
    alert
  });
}

async function handleLineWebhook(req, res, orgId) {
  let rawBody;
  try {
    rawBody = await readBody(req);
  } catch (error) {
    sendJson(res, 400, { ok: false, error: "invalid_body" });
    return;
  }

  const org = getDb().prepare("SELECT id FROM organizations WHERE id = ?").get(orgId);
  if (!org) {
    sendJson(res, 404, { ok: false, error: "not_found" });
    return;
  }

  const settings = tenants.getSettings(orgId);
  if (!line.verifySignature(settings.line_channel_secret, rawBody, req.headers["x-line-signature"])) {
    sendJson(res, 401, { ok: false, error: "invalid_line_signature" });
    return;
  }

  let payload;
  try {
    payload = JSON.parse(rawBody.toString("utf8") || "{}");
  } catch (error) {
    sendJson(res, 400, { ok: false, error: "invalid_json" });
    return;
  }

  const events = Array.isArray(payload.events) ? payload.events : [];
  for (const event of events) {
    const groupId = event?.source?.type === "group" ? event.source.groupId : "";
    if (!groupId) continue;
    if (tenants.saveGroupId(orgId, groupId) && event.replyToken) {
      try {
        await line.sendReply(
          tenants.getSettings(orgId),
          event.replyToken,
          "Newborn NEWS เชื่อมกลุ่มนี้เรียบร้อยแล้ว\nต่อไปเมื่อพบความเสี่ยง Medium/High หรือความดันต่ำกว่า Target ระบบจะแจ้งเตือนเข้ากลุ่มนี้"
        );
      } catch (error) {
        console.error("line_reply_failed", error);
      }
    }
  }

  sendJson(res, 200, { ok: true });
}

async function route(req, res, url) {
  const { pathname } = url;
  const method = req.method;

  if (method === "GET" && pathname === "/api/health") {
    sendJson(res, 200, { ok: true, service: "newborn-news-saas", logtoConfigured: config.logto.configured, time: nowIso() });
    return;
  }

  if (method === "GET" && pathname === "/auth/login") return handleLogin(req, res, url);
  if (method === "GET" && pathname === "/auth/callback") return handleCallback(req, res, url);
  if (method === "GET" && pathname === "/auth/logout") return handleLogout(req, res);

  const webhookMatch = pathname.match(/^\/api\/line\/webhook\/([\w-]+)$/);
  if (method === "POST" && webhookMatch) return handleLineWebhook(req, res, webhookMatch[1]);

  if (pathname.startsWith("/api/")) {
    const context = requireSession(req, res);
    if (!context) return;

    if (method === "GET" && pathname === "/api/me") return handleMe(req, res, context);
    if (method === "POST" && pathname === "/api/orgs") return handleCreateOrg(req, res, context);
    if (method === "POST" && pathname === "/api/session/org") return handleSwitchOrg(req, res, context);

    if (method === "PUT" && pathname === "/api/me/profile") {
      const scope = requireOrg(context, res, "member");
      if (!scope) return;
      const body = await readJson(req);
      const membership = tenants.updateMemberProfile(scope.orgId, context.user.id, {
        staffRole: body.staffRole,
        ward: body.ward
      });
      sendJson(res, 200, { ok: true, membership });
      return;
    }

    if (method === "GET" && pathname === "/api/org/members") {
      const scope = requireOrg(context, res, "member");
      if (!scope) return;
      sendJson(res, 200, { ok: true, members: tenants.listMembers(scope.orgId) });
      return;
    }

    if (method === "GET" && pathname === "/api/org/settings") {
      const scope = requireOrg(context, res, "admin");
      if (!scope) return;
      sendJson(res, 200, { ok: true, settings: tenants.publicSettings(scope.orgId) });
      return;
    }

    if (method === "PUT" && pathname === "/api/org/settings") {
      const scope = requireOrg(context, res, "admin");
      if (!scope) return;
      const body = await readJson(req);
      sendJson(res, 200, { ok: true, settings: tenants.updateSettings(scope.orgId, body) });
      return;
    }

    if (method === "POST" && pathname === "/api/org/invites") {
      const scope = requireOrg(context, res, "admin");
      if (!scope) return;
      const body = await readJson(req);
      const invite = tenants.createInvite(scope.orgId, body.role || "member", context.user.id);
      sendJson(res, 201, {
        ok: true,
        inviteUrl: `${config.baseUrl}/?invite=${invite.token}`,
        expiresAt: invite.expiresAt
      });
      return;
    }

    if (method === "POST" && pathname === "/api/invites/accept") {
      const body = await readJson(req);
      try {
        const org = tenants.acceptInvite(body.token, context.user.id);
        auth.setActiveOrg(context.session.id, org.id);
        sendJson(res, 200, { ok: true, organization: org });
      } catch (error) {
        sendJson(res, 400, { ok: false, error: error.message });
      }
      return;
    }

    const patientMatch = pathname.match(/^\/api\/patients\/(.+)$/);
    if (patientMatch) {
      const scope = requireOrg(context, res, "member");
      if (!scope) return;
      const hn = decodeURIComponent(patientMatch[1]);

      if (method === "GET") {
        const patient = patients.getPatient(scope.orgId, hn);
        if (!patient) {
          sendJson(res, 404, { ok: false, error: "patient_not_found" });
          return;
        }
        sendJson(res, 200, { ok: true, patient });
        return;
      }

      if (method === "PUT") {
        const body = await readJson(req);
        try {
          const patient = patients.savePatient(scope.orgId, context.user.id, { ...body, hn });
          sendJson(res, 200, { ok: true, patient });
        } catch (error) {
          sendJson(res, 400, { ok: false, error: error.message });
        }
        return;
      }
    }

    if (method === "GET" && pathname === "/api/assessments") {
      const scope = requireOrg(context, res, "member");
      if (!scope) return;
      sendJson(res, 200, {
        ok: true,
        assessments: assessments.listAssessments(scope.orgId, url.searchParams.get("limit"))
      });
      return;
    }

    if (method === "POST" && pathname === "/api/assessments") return handleCreateAssessment(req, res, context);

    sendJson(res, 404, { ok: false, error: "not_found" });
    return;
  }

  if (method === "GET") return serveStatic(req, res, pathname);
  sendJson(res, 405, { ok: false, error: "method_not_allowed" });
}

function createServer() {
  return http.createServer(async (req, res) => {
    securityHeaders(res);
    const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);

    try {
      await route(req, res, url);
    } catch (error) {
      console.error("request_failed", req.method, url.pathname, error);
      if (!res.headersSent) sendJson(res, 500, { ok: false, error: "internal_error" });
    }
  });
}

if (require.main === module) {
  getDb();
  createServer().listen(config.port, config.host, () => {
    console.log(`newborn-news-saas listening on http://${config.host}:${config.port}`);
    if (!config.logto.configured) {
      console.warn("Logto is not configured yet — every /api route stays locked until LOGTO_* env values are set.");
    }
  });
}

module.exports = { createServer };
