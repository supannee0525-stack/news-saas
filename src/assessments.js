"use strict";

const crypto = require("node:crypto");

const { getDb, nowIso } = require("./db");
const { cleanText } = require("./http-util");

// Same scoring rules the browser runs, so a stored score can never drift from what staff saw.
const news = require("../public/app.js");

const INPUT_FIELDS = [
  "patientName",
  "hn",
  "gestAge",
  "dol",
  "attendingDoctor",
  "assessedAt",
  "bt",
  "hr",
  "rr",
  "spo2",
  "breathing",
  "neuroColor",
  "sbp",
  "dbp"
];

function normalizeInput(raw) {
  const input = {};
  for (const field of INPUT_FIELDS) {
    input[field] = cleanText(raw?.[field], 120);
  }
  return input;
}

function buildAlertPayload(record, result) {
  const risk = result.risk || {};
  const bpOnly = !news.isEscalationRisk(result) && news.hasBloodPressureAlert(result);
  return {
    total: result.total,
    riskKey: risk.key,
    riskLabel: bpOnly ? `${risk.label} • BP ต่ำกว่า Target` : risk.label,
    assessedAt: record.assessed_at,
    patientName: record.patient_name,
    hn: record.hn,
    gestAge: record.gest_age,
    dol: record.dol,
    attendingDoctor: record.attending_doctor,
    reporterName: record.reporter_name,
    reporterRole: record.reporter_role,
    reporterWard: record.reporter_ward,
    alerts: result.alerts.map((item) => item.message),
    action: bpOnly ? "ทวนการวัดความดันและแจ้งพยาบาล/แพทย์ผู้รับผิดชอบตามแนวทางหน่วยงาน" : risk.action,
    frequency: bpOnly ? "ประเมินซ้ำตามแนวทางของหน่วยงาน" : risk.frequency
  };
}

function createAssessment({ orgId, user, membership, input: rawInput }) {
  const input = normalizeInput(rawInput);
  const result = news.calculateNEWS(input);

  if (!result.complete) {
    const error = new Error("assessment_incomplete");
    error.details = result.problems.map((item) => item.message);
    throw error;
  }

  const db = getDb();
  const id = crypto.randomUUID();
  const createdAt = nowIso();
  const assessedAt = input.assessedAt || createdAt;

  db.prepare(
    `INSERT INTO assessments (
       id, org_id, created_by, patient_name, hn, gest_age, dol, attending_doctor,
       reporter_name, reporter_role, reporter_ward, total, risk_key, bp_alert_count,
       input_json, result_json, alert_status, assessed_at, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    orgId,
    user.id,
    input.patientName || null,
    input.hn || null,
    input.gestAge || null,
    input.dol || null,
    input.attendingDoctor || null,
    user.name || null,
    membership?.staff_role || null,
    membership?.ward || null,
    result.total,
    result.risk.key,
    result.bloodPressure.alerts.length,
    JSON.stringify(input),
    JSON.stringify(result),
    "pending",
    assessedAt,
    createdAt
  );

  const record = db.prepare("SELECT * FROM assessments WHERE id = ?").get(id);
  return { record, result, alertPayload: buildAlertPayload(record, result) };
}

function setAlertStatus(id, status) {
  getDb().prepare("UPDATE assessments SET alert_status = ? WHERE id = ?").run(status, id);
}

function toApiRecord(row) {
  const input = JSON.parse(row.input_json);
  const result = JSON.parse(row.result_json);
  return {
    id: row.id,
    assessedAt: row.assessed_at,
    createdAt: row.created_at,
    patientName: row.patient_name,
    hn: row.hn,
    gestAge: row.gest_age,
    dol: row.dol,
    attendingDoctor: row.attending_doctor,
    reporter: {
      name: row.reporter_name,
      role: row.reporter_role,
      ward: row.reporter_ward
    },
    total: row.total,
    riskKey: row.risk_key,
    riskLabel: result.risk?.label || "",
    bpAlertCount: row.bp_alert_count,
    alertStatus: row.alert_status,
    input,
    scores: result.details.map((item) => ({ key: item.key, label: item.label, score: item.score, rule: item.rule })),
    bloodPressure: {
      calculatedMap: result.bloodPressure?.calculatedMap ?? null,
      calculatedPP: result.bloodPressure?.calculatedPP ?? null,
      target: result.bloodPressure?.target || null,
      alerts: (result.bloodPressure?.alerts || []).map((item) => item.message)
    },
    alerts: (result.alerts || []).map((item) => item.message)
  };
}

function listAssessments(orgId, limit = 50) {
  const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
  return getDb()
    .prepare("SELECT * FROM assessments WHERE org_id = ? ORDER BY created_at DESC LIMIT ?")
    .all(orgId, safeLimit)
    .map(toApiRecord);
}

function getAssessment(orgId, id) {
  const row = getDb().prepare("SELECT * FROM assessments WHERE org_id = ? AND id = ?").get(orgId, id);
  return row ? toApiRecord(row) : null;
}

module.exports = { createAssessment, getAssessment, listAssessments, setAlertStatus, toApiRecord };
