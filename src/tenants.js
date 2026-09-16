"use strict";

const crypto = require("node:crypto");

const config = require("./config");
const { getDb, nowIso } = require("./db");
const { cleanText } = require("./http-util");

const ROLE_RANK = { member: 1, admin: 2, owner: 3 };

function hashToken(token) {
  return crypto.createHash("sha256").update(String(token)).digest("hex");
}

function createOrg(userId, name) {
  const db = getDb();
  const orgName = cleanText(name, 80);
  if (!orgName) throw new Error("org_name_required");

  const id = crypto.randomUUID();
  const now = nowIso();

  db.transaction(() => {
    db.prepare("INSERT INTO organizations (id, name, plan, created_by, created_at) VALUES (?, ?, 'trial', ?, ?)").run(
      id,
      orgName,
      userId,
      now
    );
    db.prepare("INSERT INTO memberships (org_id, user_id, role, created_at) VALUES (?, ?, 'owner', ?)").run(id, userId, now);
    db.prepare("INSERT INTO org_settings (org_id, alert_enabled, updated_at) VALUES (?, 1, ?)").run(id, now);
  })();

  return db.prepare("SELECT * FROM organizations WHERE id = ?").get(id);
}

function listOrgsForUser(userId) {
  return getDb()
    .prepare(
      `SELECT o.id, o.name, o.plan, m.role, m.staff_role, m.ward
       FROM memberships m
       JOIN organizations o ON o.id = m.org_id
       WHERE m.user_id = ?
       ORDER BY m.created_at`
    )
    .all(userId);
}

function getMembership(orgId, userId) {
  if (!orgId || !userId) return null;
  return getDb().prepare("SELECT * FROM memberships WHERE org_id = ? AND user_id = ?").get(orgId, userId) || null;
}

function hasRole(membership, minimumRole) {
  if (!membership) return false;
  return ROLE_RANK[membership.role] >= ROLE_RANK[minimumRole];
}

function updateMemberProfile(orgId, userId, { staffRole, ward }) {
  const db = getDb();
  db.prepare("UPDATE memberships SET staff_role = ?, ward = ? WHERE org_id = ? AND user_id = ?").run(
    cleanText(staffRole, 60) || null,
    cleanText(ward, 60) || null,
    orgId,
    userId
  );
  return getMembership(orgId, userId);
}

function listMembers(orgId) {
  return getDb()
    .prepare(
      `SELECT m.user_id, m.role, m.staff_role, m.ward, m.created_at, u.name, u.email
       FROM memberships m
       JOIN users u ON u.id = m.user_id
       WHERE m.org_id = ?
       ORDER BY m.created_at`
    )
    .all(orgId);
}

function createInvite(orgId, role, createdBy) {
  if (!["admin", "member"].includes(role)) throw new Error("invalid_role");
  const db = getDb();
  const token = crypto.randomBytes(24).toString("base64url");
  const now = Date.now();

  db.prepare(
    `INSERT INTO invites (token_hash, org_id, role, created_by, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(
    hashToken(token),
    orgId,
    role,
    createdBy,
    new Date(now).toISOString(),
    new Date(now + config.inviteTtlMs).toISOString()
  );

  return { token, expiresAt: new Date(now + config.inviteTtlMs).toISOString() };
}

function acceptInvite(token, userId) {
  const db = getDb();
  const invite = db.prepare("SELECT * FROM invites WHERE token_hash = ?").get(hashToken(token));
  if (!invite) throw new Error("invite_not_found");
  if (invite.used_at) throw new Error("invite_already_used");
  if (new Date(invite.expires_at).getTime() < Date.now()) throw new Error("invite_expired");

  const now = nowIso();
  db.transaction(() => {
    db.prepare(
      `INSERT INTO memberships (org_id, user_id, role, created_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(org_id, user_id) DO NOTHING`
    ).run(invite.org_id, userId, invite.role, now);
    db.prepare("UPDATE invites SET used_at = ?, used_by = ? WHERE token_hash = ?").run(now, userId, invite.token_hash);
  })();

  return db.prepare("SELECT * FROM organizations WHERE id = ?").get(invite.org_id);
}

function getSettings(orgId) {
  const db = getDb();
  const row = db.prepare("SELECT * FROM org_settings WHERE org_id = ?").get(orgId);
  if (row) return row;
  const now = nowIso();
  db.prepare("INSERT INTO org_settings (org_id, alert_enabled, updated_at) VALUES (?, 1, ?)").run(orgId, now);
  return db.prepare("SELECT * FROM org_settings WHERE org_id = ?").get(orgId);
}

function maskSecret(value) {
  const text = String(value || "");
  if (!text) return "";
  return `••••••${text.slice(-4)}`;
}

function publicSettings(orgId) {
  const row = getSettings(orgId);
  return {
    lineConfigured: Boolean(row.line_channel_access_token && row.line_group_id),
    lineTokenPreview: maskSecret(row.line_channel_access_token),
    lineSecretPreview: maskSecret(row.line_channel_secret),
    lineGroupId: row.line_group_id || "",
    alertEnabled: Boolean(row.alert_enabled),
    webhookUrl: `${config.baseUrl}/api/line/webhook/${orgId}`,
    updatedAt: row.updated_at
  };
}

function updateSettings(orgId, patch) {
  const db = getDb();
  const current = getSettings(orgId);
  const next = {
    line_channel_access_token:
      patch.lineChannelAccessToken === undefined
        ? current.line_channel_access_token
        : cleanText(patch.lineChannelAccessToken, 400) || null,
    line_channel_secret:
      patch.lineChannelSecret === undefined ? current.line_channel_secret : cleanText(patch.lineChannelSecret, 200) || null,
    line_group_id: patch.lineGroupId === undefined ? current.line_group_id : cleanText(patch.lineGroupId, 120) || null,
    alert_enabled: patch.alertEnabled === undefined ? current.alert_enabled : patch.alertEnabled ? 1 : 0
  };

  db.prepare(
    `UPDATE org_settings
     SET line_channel_access_token = ?, line_channel_secret = ?, line_group_id = ?, alert_enabled = ?, updated_at = ?
     WHERE org_id = ?`
  ).run(
    next.line_channel_access_token,
    next.line_channel_secret,
    next.line_group_id,
    next.alert_enabled,
    nowIso(),
    orgId
  );

  return publicSettings(orgId);
}

function saveGroupId(orgId, groupId) {
  const db = getDb();
  const current = getSettings(orgId);
  if (current.line_group_id) return false;
  db.prepare("UPDATE org_settings SET line_group_id = ?, updated_at = ? WHERE org_id = ?").run(groupId, nowIso(), orgId);
  return true;
}

module.exports = {
  acceptInvite,
  createInvite,
  createOrg,
  getMembership,
  getSettings,
  hasRole,
  listMembers,
  listOrgsForUser,
  publicSettings,
  saveGroupId,
  updateMemberProfile,
  updateSettings
};
