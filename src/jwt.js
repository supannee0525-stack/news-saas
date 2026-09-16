"use strict";

const crypto = require("node:crypto");

const CLOCK_SKEW_SECONDS = 60;
const JWKS_REFETCH_COOLDOWN_MS = 60 * 1000;

const ALGORITHMS = {
  RS256: { hash: "sha256", options: () => ({}) },
  RS384: { hash: "sha384", options: () => ({}) },
  RS512: { hash: "sha512", options: () => ({}) },
  PS256: { hash: "sha256", options: () => ({ padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength: crypto.constants.RSA_PSS_SALTLEN_DIGEST }) },
  PS384: { hash: "sha384", options: () => ({ padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength: crypto.constants.RSA_PSS_SALTLEN_DIGEST }) },
  PS512: { hash: "sha512", options: () => ({ padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength: crypto.constants.RSA_PSS_SALTLEN_DIGEST }) },
  ES256: { hash: "sha256", options: () => ({ dsaEncoding: "ieee-p1363" }) },
  ES384: { hash: "sha384", options: () => ({ dsaEncoding: "ieee-p1363" }) },
  ES512: { hash: "sha512", options: () => ({ dsaEncoding: "ieee-p1363" }) }
};

const jwksCache = new Map();

function decodeSegment(segment) {
  return JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
}

function decodeJwt(token) {
  const parts = String(token || "").split(".");
  if (parts.length !== 3) throw new Error("jwt_malformed");
  return {
    header: decodeSegment(parts[0]),
    payload: decodeSegment(parts[1]),
    signingInput: `${parts[0]}.${parts[1]}`,
    signature: Buffer.from(parts[2], "base64url")
  };
}

async function fetchJwks(jwksUri) {
  const response = await fetch(jwksUri, { headers: { accept: "application/json" } });
  if (!response.ok) throw new Error(`jwks_fetch_failed_${response.status}`);
  const body = await response.json();
  if (!Array.isArray(body.keys)) throw new Error("jwks_invalid");
  return body.keys;
}

async function getSigningKey(jwksUri, kid) {
  let entry = jwksCache.get(jwksUri);

  if (!entry) {
    entry = { keys: await fetchJwks(jwksUri), fetchedAt: Date.now() };
    jwksCache.set(jwksUri, entry);
  }

  let jwk = entry.keys.find((key) => key.kid === kid) || (!kid && entry.keys.length === 1 ? entry.keys[0] : null);

  if (!jwk && Date.now() - entry.fetchedAt > JWKS_REFETCH_COOLDOWN_MS) {
    entry = { keys: await fetchJwks(jwksUri), fetchedAt: Date.now() };
    jwksCache.set(jwksUri, entry);
    jwk = entry.keys.find((key) => key.kid === kid) || null;
  }

  if (!jwk) throw new Error("jwt_key_not_found");
  return crypto.createPublicKey({ key: jwk, format: "jwk" });
}

async function verifyJwt(token, { jwksUri, issuer, audience, nonce }) {
  const { header, payload, signingInput, signature } = decodeJwt(token);
  const algorithm = ALGORITHMS[header.alg];
  if (!algorithm) throw new Error("jwt_alg_unsupported");

  const key = await getSigningKey(jwksUri, header.kid);
  const valid = crypto.verify(
    algorithm.hash,
    Buffer.from(signingInput),
    { key, ...algorithm.options() },
    signature
  );
  if (!valid) throw new Error("jwt_signature_invalid");

  const now = Math.floor(Date.now() / 1000);
  if (issuer && payload.iss !== issuer) throw new Error("jwt_issuer_mismatch");

  const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (audience && !audiences.includes(audience)) throw new Error("jwt_audience_mismatch");

  if (typeof payload.exp !== "number" || payload.exp + CLOCK_SKEW_SECONDS < now) throw new Error("jwt_expired");
  if (typeof payload.iat === "number" && payload.iat - CLOCK_SKEW_SECONDS > now) throw new Error("jwt_issued_in_future");
  if (nonce && payload.nonce !== nonce) throw new Error("jwt_nonce_mismatch");

  return payload;
}

module.exports = { decodeJwt, verifyJwt };
