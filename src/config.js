"use strict";

const path = require("node:path");

const ROOT = path.join(__dirname, "..");

function trimSlash(value) {
  return String(value || "").replace(/\/+$/, "");
}

const logtoEndpoint = trimSlash(process.env.LOGTO_ENDPOINT);
const logtoAppId = (process.env.LOGTO_APP_ID || "").trim();
const logtoAppSecret = (process.env.LOGTO_APP_SECRET || "").trim();

const config = {
  port: Number(process.env.PORT || 5640),
  host: process.env.HOST || "127.0.0.1",
  rootDir: ROOT,
  publicDir: path.join(ROOT, "public"),
  dataDir: process.env.DATA_DIR || path.join(ROOT, "data"),
  baseUrl: trimSlash(process.env.BASE_URL || "https://ai4you.click/newborn-saas"),
  cookieName: "nns_session",
  secureCookie: process.env.SECURE_COOKIE !== "false",
  sessionTtlMs: 12 * 60 * 60 * 1000,
  authStateTtlMs: 10 * 60 * 1000,
  inviteTtlMs: 7 * 24 * 60 * 60 * 1000,
  maxBodyBytes: 128 * 1024,
  logto: {
    endpoint: logtoEndpoint,
    appId: logtoAppId,
    appSecret: logtoAppSecret,
    scope: "openid profile email",
    configured: Boolean(logtoEndpoint && logtoAppId && logtoAppSecret)
  }
};

config.callbackUrl = `${config.baseUrl}/auth/callback`;

module.exports = config;
