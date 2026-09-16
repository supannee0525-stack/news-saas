"use strict";

const crypto = require("node:crypto");

const { cleanText } = require("./http-util");

const LINE_PUSH_URL = "https://api.line.me/v2/bot/message/push";
const LINE_REPLY_URL = "https://api.line.me/v2/bot/message/reply";
const ALERT_DEDUPE_MS = 10 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 8000;

const recentAlerts = new Map();

function maskIdentifier(value) {
  const text = cleanText(value, 60);
  if (!text) return "";
  if (text.length <= 4) return "***";
  return `${"*".repeat(Math.min(6, text.length - 4))}${text.slice(-4)}`;
}

function formatDisplayDate(value) {
  const date = value ? new Date(value) : new Date();
  const safeDate = Number.isNaN(date.getTime()) ? new Date() : date;
  return new Intl.DateTimeFormat("th-TH", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "Asia/Bangkok"
  }).format(safeDate);
}

function buildLineMessage(payload) {
  const total = Number(payload.total);
  const alerts = Array.isArray(payload.alerts) ? payload.alerts : [];
  const alertLines = alerts.slice(0, 8).map((item) => `- ${cleanText(item, 160)}`);
  const moreText = alerts.length > 8 ? [`- และอีก ${alerts.length - 8} รายการ`] : [];

  const lines = [
    "🚨 Newborn NEWS Alert",
    `ระดับ: ${cleanText(payload.riskLabel || payload.riskKey, 80)}`,
    `คะแนนรวม: ${Number.isFinite(total) ? total : "-"}`,
    `เวลา: ${formatDisplayDate(payload.assessedAt)}`,
    payload.patientName ? `ผู้ป่วย/เตียง: ${cleanText(payload.patientName, 80)}` : "",
    payload.hn ? `HN: ${maskIdentifier(payload.hn)}` : "",
    payload.gestAge ? `อายุครรภ์: ${cleanText(payload.gestAge, 40)}` : "",
    payload.dol ? `DOL: ${cleanText(payload.dol, 12)}` : "",
    payload.attendingDoctor ? `แพทย์เจ้าของไข้: ${cleanText(payload.attendingDoctor, 80)}` : "",
    payload.reporterName ? `ผู้รายงาน/ประเมิน: ${cleanText(payload.reporterName, 60)}${payload.reporterRole ? ` (${cleanText(payload.reporterRole, 40)})` : ""}` : "",
    payload.reporterWard ? `หอผู้ป่วย: ${cleanText(payload.reporterWard, 60)}` : "",
    "ค่าผิดปกติ:",
    ...alertLines,
    ...moreText,
    `แนวทาง: ${cleanText(payload.action, 220) || "ประเมินและแจ้งเจ้าหน้าที่ตามแนวทางหน่วยงาน"}`,
    `ประเมินซ้ำ: ${cleanText(payload.frequency, 80) || "-"}`
  ].filter(Boolean);

  return lines.join("\n").slice(0, 4800);
}

function alertFingerprint(orgId, payload) {
  const base = {
    orgId,
    assessedAt: payload.assessedAt,
    patientName: cleanText(payload.patientName, 80),
    hn: cleanText(payload.hn, 80),
    total: Number(payload.total),
    riskKey: payload.riskKey,
    alerts: Array.isArray(payload.alerts) ? payload.alerts.slice(0, 8) : []
  };
  return crypto.createHash("sha256").update(JSON.stringify(base)).digest("hex");
}

function isDuplicateAlert(fingerprint) {
  const now = Date.now();
  for (const [key, createdAt] of recentAlerts.entries()) {
    if (now - createdAt > ALERT_DEDUPE_MS) recentAlerts.delete(key);
  }
  if (recentAlerts.has(fingerprint)) return true;
  recentAlerts.set(fingerprint, now);
  return false;
}

async function postToLine(url, accessToken, body) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${accessToken}`,
        "content-type": "application/json"
      },
      body: JSON.stringify(body),
      signal: controller.signal
    });

    if (!response.ok) {
      const text = await response.text();
      throw new Error(`line_request_failed_${response.status}: ${text || response.statusText}`);
    }

    return { status: response.status, requestId: response.headers.get("x-line-request-id") || "" };
  } finally {
    clearTimeout(timeout);
  }
}

async function sendAlert(orgId, settings, payload) {
  if (!settings.alert_enabled) return { sent: false, reason: "alerts_disabled" };
  if (!settings.line_channel_access_token || !settings.line_group_id) {
    return { sent: false, reason: "line_not_configured" };
  }

  const fingerprint = alertFingerprint(orgId, payload);
  if (isDuplicateAlert(fingerprint)) return { sent: false, reason: "duplicate" };

  const result = await postToLine(LINE_PUSH_URL, settings.line_channel_access_token, {
    to: settings.line_group_id,
    messages: [{ type: "text", text: buildLineMessage(payload) }]
  });

  return { sent: true, requestId: result.requestId };
}

async function sendReply(settings, replyToken, text) {
  if (!settings.line_channel_access_token || !replyToken) return null;
  return postToLine(LINE_REPLY_URL, settings.line_channel_access_token, {
    replyToken,
    messages: [{ type: "text", text }]
  });
}

function verifySignature(channelSecret, rawBody, signature) {
  if (!channelSecret || !signature) return false;
  const expected = crypto.createHmac("sha256", channelSecret).update(rawBody).digest("base64");
  const expectedBuffer = Buffer.from(expected);
  const actualBuffer = Buffer.from(String(signature));
  return expectedBuffer.length === actualBuffer.length && crypto.timingSafeEqual(expectedBuffer, actualBuffer);
}

module.exports = {
  buildLineMessage,
  formatDisplayDate,
  maskIdentifier,
  sendAlert,
  sendReply,
  verifySignature
};
