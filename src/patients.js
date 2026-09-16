"use strict";

const { getDb, nowIso } = require("./db");
const { cleanText } = require("./http-util");

const DAY_MS = 24 * 60 * 60 * 1000;

function normalizeHn(value) {
  return cleanText(value, 60);
}

function isValidDate(value) {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(new Date(`${value}T00:00:00Z`).getTime());
}

// The unit counts the day of birth as DOL 1, so a baby born today is on day 1.
function dolFromBirthDate(birthDate, today = new Date()) {
  if (!birthDate || !isValidDate(birthDate)) return null;
  const birth = Date.parse(`${birthDate}T00:00:00Z`);
  const now = Date.parse(`${today.toISOString().slice(0, 10)}T00:00:00Z`);
  const days = Math.floor((now - birth) / DAY_MS) + 1;
  return days >= 1 ? days : null;
}

function getPatient(orgId, hn) {
  const row = getDb().prepare("SELECT * FROM patients WHERE org_id = ? AND hn = ?").get(orgId, normalizeHn(hn));
  if (!row) return null;
  return {
    hn: row.hn,
    name: row.name || "",
    gestAge: row.gest_age || "",
    birthDate: row.birth_date || "",
    dol: dolFromBirthDate(row.birth_date),
    updatedAt: row.updated_at
  };
}

function savePatient(orgId, userId, input) {
  const hn = normalizeHn(input.hn);
  if (!hn) throw new Error("hn_required");

  const birthDate = cleanText(input.birthDate, 10);
  if (birthDate && !isValidDate(birthDate)) throw new Error("invalid_birth_date");

  const db = getDb();
  const now = nowIso();
  const existing = db.prepare("SELECT * FROM patients WHERE org_id = ? AND hn = ?").get(orgId, hn);

  // A blank field means "leave what we already know" rather than "erase it".
  const name = cleanText(input.name, 120) || existing?.name || null;
  const gestAge = cleanText(input.gestAge, 40) || existing?.gest_age || null;
  const nextBirthDate = birthDate || existing?.birth_date || null;

  db.prepare(
    `INSERT INTO patients (org_id, hn, name, gest_age, birth_date, updated_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(org_id, hn) DO UPDATE SET
       name = excluded.name,
       gest_age = excluded.gest_age,
       birth_date = excluded.birth_date,
       updated_by = excluded.updated_by,
       updated_at = excluded.updated_at`
  ).run(orgId, hn, name, gestAge, nextBirthDate, userId, existing?.created_at || now, now);

  return getPatient(orgId, hn);
}

module.exports = { dolFromBirthDate, getPatient, savePatient };
