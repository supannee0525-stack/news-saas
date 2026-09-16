"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "nns-test-"));
process.env.SECURE_COOKIE = "false";
process.env.BASE_URL = "http://127.0.0.1";

const config = require("../src/config");
const { createServer } = require("../server");
const auth = require("../src/auth");
const tenants = require("../src/tenants");
const { getDb, nowIso } = require("../src/db");

const results = [];

async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
  } catch (error) {
    results.push({ name, ok: false, error });
  }
}

function seedUser(name) {
  const id = `user_${crypto.randomBytes(6).toString("hex")}`;
  getDb()
    .prepare("INSERT INTO users (id, email, name, created_at) VALUES (?, ?, ?, ?)")
    .run(id, `${id}@example.com`, name, nowIso());
  return getDb().prepare("SELECT * FROM users WHERE id = ?").get(id);
}

function completeInput(overrides = {}) {
  return {
    patientName: "Baby Test",
    hn: "HN001",
    gestAge: "30",
    dol: "7",
    assessedAt: "2026-09-16T08:00",
    bt: "36.8",
    hr: "140",
    rr: "48",
    spo2: "98",
    breathing: "normal",
    neuroColor: "pink-alert",
    sbp: "52",
    dbp: "28",
    ...overrides
  };
}

async function main() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  const call = (pathname, { token, method = "GET", body, headers = {} } = {}) =>
    fetch(`${base}${pathname}`, {
      method,
      headers: {
        "content-type": "application/json",
        ...(token ? { cookie: `${config.cookieName}=${token}` } : {}),
        ...headers
      },
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body)
    });

  // Two tenants, three users: owner of A, member of A, owner of B.
  const ownerA = seedUser("Owner A");
  const memberA = seedUser("Member A");
  const ownerB = seedUser("Owner B");

  const orgA = tenants.createOrg(ownerA.id, "NICU โรงพยาบาล A");
  const orgB = tenants.createOrg(ownerB.id, "NICU โรงพยาบาล B");
  const inviteA = tenants.createInvite(orgA.id, "member", ownerA.id);
  tenants.acceptInvite(inviteA.token, memberA.id);

  const sessionOwnerA = auth.createSession(ownerA.id);
  const sessionMemberA = auth.createSession(memberA.id);
  const sessionOwnerB = auth.createSession(ownerB.id);

  await test("unauthenticated API calls are rejected", async () => {
    for (const pathname of ["/api/me", "/api/assessments", "/api/org/settings"]) {
      const response = await call(pathname);
      assert.equal(response.status, 401, `${pathname} should be 401`);
    }
  });

  await test("a bogus session cookie is rejected", async () => {
    const response = await call("/api/me", { token: "not-a-real-session-token" });
    assert.equal(response.status, 401);
  });

  await test("session resolves to the right user and org", async () => {
    const response = await call("/api/me", { token: sessionOwnerA.token });
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.equal(body.user.id, ownerA.id);
    assert.equal(body.activeOrg.id, orgA.id);
    assert.equal(body.activeOrg.role, "owner");
  });

  let assessmentA;
  await test("an assessment is stored for the caller's org", async () => {
    const response = await call("/api/assessments", {
      token: sessionOwnerA.token,
      method: "POST",
      body: { input: completeInput() }
    });
    const body = await response.json();
    assert.equal(response.status, 201);
    assert.equal(body.assessment.total, 0);
    assert.equal(body.assessment.riskKey, "normal");
    assessmentA = body.assessment;

    const row = getDb().prepare("SELECT org_id FROM assessments WHERE id = ?").get(assessmentA.id);
    assert.equal(row.org_id, orgA.id);
  });

  await test("the server scores the assessment itself and ignores client-sent totals", async () => {
    const response = await call("/api/assessments", {
      token: sessionOwnerA.token,
      method: "POST",
      body: {
        input: completeInput({ patientName: "Baby Tamper", bt: "39.2", hr: "205" }),
        total: 0,
        riskKey: "normal"
      }
    });
    const body = await response.json();
    assert.equal(response.status, 201);
    assert.equal(body.assessment.total, 6, "BT 39.2 (3) + HR 205 (3) must score 6");
    assert.equal(body.assessment.riskKey, "medium");
  });

  await test("an incomplete assessment is refused", async () => {
    const response = await call("/api/assessments", {
      token: sessionOwnerA.token,
      method: "POST",
      body: { input: completeInput({ bt: "" }) }
    });
    const body = await response.json();
    assert.equal(response.status, 400);
    assert.equal(body.error, "assessment_incomplete");
  });

  await test("another tenant cannot see this tenant's assessments", async () => {
    const response = await call("/api/assessments", { token: sessionOwnerB.token });
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.equal(body.assessments.length, 0, "org B must start empty");

    const ownList = await (await call("/api/assessments", { token: sessionOwnerA.token })).json();
    assert.equal(ownList.assessments.length, 2);
    assert.ok(ownList.assessments.every((item) => item.patientName !== undefined));
  });

  await test("a member of the same org shares that org's history", async () => {
    const response = await call("/api/assessments", { token: sessionMemberA.token });
    const body = await response.json();
    assert.equal(body.assessments.length, 2);
  });

  await test("switching to an org you do not belong to is refused", async () => {
    const response = await call("/api/session/org", {
      token: sessionOwnerB.token,
      method: "POST",
      body: { orgId: orgA.id }
    });
    assert.equal(response.status, 403);

    const after = await (await call("/api/me", { token: sessionOwnerB.token })).json();
    assert.equal(after.activeOrg.id, orgB.id);
  });

  await test("a member cannot read or change org settings", async () => {
    const read = await call("/api/org/settings", { token: sessionMemberA.token });
    assert.equal(read.status, 403);

    const write = await call("/api/org/settings", {
      token: sessionMemberA.token,
      method: "PUT",
      body: { lineChannelAccessToken: "member-should-not-set-this" }
    });
    assert.equal(write.status, 403);

    const stored = tenants.getSettings(orgA.id);
    assert.equal(stored.line_channel_access_token, null);
  });

  await test("LINE credentials stay inside their own org and are never echoed back in full", async () => {
    const saved = await call("/api/org/settings", {
      token: sessionOwnerA.token,
      method: "PUT",
      body: { lineChannelAccessToken: "secret-token-aaaa1111", lineChannelSecret: "secret-secret-bbbb2222" }
    });
    const body = await saved.json();
    assert.equal(saved.status, 200);
    assert.ok(!JSON.stringify(body).includes("secret-token-aaaa1111"), "token must not be returned in full");
    assert.equal(body.settings.lineTokenPreview, "••••••1111");

    const otherOrg = await (await call("/api/org/settings", { token: sessionOwnerB.token })).json();
    assert.equal(otherOrg.settings.lineTokenPreview, "");
    assert.equal(tenants.getSettings(orgB.id).line_channel_access_token, null);
  });

  await test("the LINE webhook rejects a wrong signature", async () => {
    const payload = JSON.stringify({ events: [{ source: { type: "group", groupId: "C-fake" }, replyToken: "x" }] });
    const response = await call(`/api/line/webhook/${orgA.id}`, {
      method: "POST",
      body: payload,
      headers: { "x-line-signature": "totally-wrong" }
    });
    assert.equal(response.status, 401);
    assert.equal(tenants.getSettings(orgA.id).line_group_id, null);
  });

  await test("the LINE webhook accepts a correct signature and binds the group to that org only", async () => {
    const payload = JSON.stringify({ events: [{ source: { type: "group", groupId: "C-real-group" } }] });
    const signature = crypto.createHmac("sha256", "secret-secret-bbbb2222").update(payload).digest("base64");
    const response = await call(`/api/line/webhook/${orgA.id}`, {
      method: "POST",
      body: payload,
      headers: { "x-line-signature": signature }
    });
    assert.equal(response.status, 200);
    assert.equal(tenants.getSettings(orgA.id).line_group_id, "C-real-group");
    assert.equal(tenants.getSettings(orgB.id).line_group_id, null);
  });

  await test("an unknown org id in the webhook path is a 404", async () => {
    const response = await call("/api/line/webhook/does-not-exist", {
      method: "POST",
      body: JSON.stringify({ events: [] }),
      headers: { "x-line-signature": "whatever" }
    });
    assert.equal(response.status, 404);
  });

  await test("saving an assessment remembers the patient for next time", async () => {
    await call("/api/assessments", {
      token: sessionOwnerA.token,
      method: "POST",
      body: { input: completeInput({ hn: "HN-REMEMBER", patientName: "Baby Remember", gestAge: "31" }), birthDate: "2026-09-10" }
    });

    const response = await call("/api/patients/HN-REMEMBER", { token: sessionOwnerA.token });
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.equal(body.patient.name, "Baby Remember");
    assert.equal(body.patient.gestAge, "31");
    assert.equal(body.patient.birthDate, "2026-09-10");
  });

  await test("day of life counts the day of birth as day 1", async () => {
    const { dolFromBirthDate } = require("../src/patients");
    const today = new Date("2026-09-16T09:00:00Z");
    assert.equal(dolFromBirthDate("2026-09-16", today), 1, "born today = DOL 1");
    assert.equal(dolFromBirthDate("2026-09-15", today), 2);
    assert.equal(dolFromBirthDate("2026-09-10", today), 7);
    assert.equal(dolFromBirthDate("2026-09-17", today), null, "a future birth date has no DOL");
    assert.equal(dolFromBirthDate("", today), null);
    assert.equal(dolFromBirthDate("16/09/2026", today), null);
  });

  await test("a patient saved by one hospital is invisible to another", async () => {
    const response = await call("/api/patients/HN-REMEMBER", { token: sessionOwnerB.token });
    assert.equal(response.status, 404, "org B must not see org A's patient");

    await call("/api/patients/HN-REMEMBER", {
      token: sessionOwnerB.token,
      method: "PUT",
      body: { name: "Different Baby", gestAge: "40" }
    });

    const orgAView = await (await call("/api/patients/HN-REMEMBER", { token: sessionOwnerA.token })).json();
    assert.equal(orgAView.patient.name, "Baby Remember", "org B's write must not touch org A's record");

    const orgBView = await (await call("/api/patients/HN-REMEMBER", { token: sessionOwnerB.token })).json();
    assert.equal(orgBView.patient.name, "Different Baby");
  });

  await test("an unknown HN returns not found instead of an empty record", async () => {
    const response = await call("/api/patients/HN-NEVER-SEEN", { token: sessionOwnerA.token });
    assert.equal(response.status, 404);
  });

  await test("a blank field keeps what we already knew about the patient", async () => {
    await call("/api/patients/HN-KEEP", {
      token: sessionOwnerA.token,
      method: "PUT",
      body: { name: "Baby Keep", gestAge: "29", birthDate: "2026-09-01" }
    });
    await call("/api/patients/HN-KEEP", {
      token: sessionOwnerA.token,
      method: "PUT",
      body: { name: "", gestAge: "", birthDate: "" }
    });

    const body = await (await call("/api/patients/HN-KEEP", { token: sessionOwnerA.token })).json();
    assert.equal(body.patient.name, "Baby Keep");
    assert.equal(body.patient.gestAge, "29");
    assert.equal(body.patient.birthDate, "2026-09-01");
  });

  await test("an invalid birth date is refused", async () => {
    const response = await call("/api/patients/HN-BADDATE", {
      token: sessionOwnerA.token,
      method: "PUT",
      body: { name: "Baby", birthDate: "31/12/2026" }
    });
    const body = await response.json();
    assert.equal(response.status, 400);
    assert.equal(body.error, "invalid_birth_date");
  });

  await test("patient lookup needs a session", async () => {
    const response = await call("/api/patients/HN-REMEMBER");
    assert.equal(response.status, 401);
  });

  await test("wristband text yields the HN, the name and the birth date", async () => {
    const wristband = require("../public/wristband.js");

    const band = wristband.parseWristband(
      ["ward : NICU", "ด.ช. สมชาย ใจดี", "HN 690034945", "วันเกิด 12/09/2568", "แพ้ยา : ไม่มี"].join("\n")
    );
    assert.equal(band.hn, "690034945");
    assert.equal(band.name, "สมชาย ใจดี");
    assert.equal(band.birthDate, "2025-09-12", "2568 is a Buddhist year and must come back as 2025");
  });

  await test("the HN is still found when the label is missing", async () => {
    const wristband = require("../public/wristband.js");
    assert.equal(wristband.findHn("ward Semi ICU\nนางสาว ทดสอบ ระบบ\n690034945  อายุ 73 ปี"), "690034945");
    assert.equal(wristband.findHn("เตียง 7 อายุ 3 วัน"), "", "short numbers are not hospital numbers");
  });

  await test("a date is read from Thai month names and Arabic or Thai digits", async () => {
    const wristband = require("../public/wristband.js");
    assert.equal(wristband.findBirthDate("เกิด 5 ก.ย. 2568"), "2025-09-05");
    assert.equal(wristband.findBirthDate("DOB 2026-09-12"), "2026-09-12");
    assert.equal(wristband.findBirthDate("๑๒/๐๙/๒๕๖๘"), "2025-09-12", "Thai digits must be read too");
    assert.equal(wristband.findBirthDate("32/13/2568"), "", "an impossible date is rejected");
  });

  await test("a misread title in front of the name is dropped", async () => {
    const wristband = require("../public/wristband.js");
    assert.equal(wristband.findName("x. ในกรอบ ทดสอบ"), "ในกรอบ ทดสอบ");
    assert.equal(wristband.findName("ด.ช. สมชาย ใจดี"), "สมชาย ใจดี");
    assert.equal(wristband.findName("LNA ทดสอบ ระบบดี"), "ทดสอบ ระบบดี");
  });

  await test("labels printed on the band never end up inside the name", async () => {
    const wristband = require("../public/wristband.js");
    const name = wristband.findName(["ward : Semi ICU", "ชื่อ นาง ทดสอบ นามสมมติ", "อายุ 73 ปี"].join("\n"));
    assert.equal(name, "ทดสอบ นามสมมติ");
  });

  await test("an invite can only be used once", async () => {
    const invite = tenants.createInvite(orgA.id, "member", ownerA.id);
    const newUser = seedUser("Late Joiner");
    const session = auth.createSession(newUser.id);

    const first = await call("/api/invites/accept", {
      token: session.token,
      method: "POST",
      body: { token: invite.token }
    });
    assert.equal(first.status, 200);

    const second = await call("/api/invites/accept", {
      token: session.token,
      method: "POST",
      body: { token: invite.token }
    });
    const body = await second.json();
    assert.equal(second.status, 400);
    assert.equal(body.error, "invite_already_used");
  });

  await test("an expired session stops working", async () => {
    const user = seedUser("Expired User");
    const session = auth.createSession(user.id);
    getDb()
      .prepare("UPDATE sessions SET expires_at = ? WHERE id = ?")
      .run(new Date(Date.now() - 1000).toISOString(), auth.hashToken(session.token));

    const response = await call("/api/me", { token: session.token });
    assert.equal(response.status, 401);
  });

  await test("logout invalidates the session", async () => {
    const user = seedUser("Bye User");
    const session = auth.createSession(user.id);
    await call("/auth/logout", { token: session.token });
    const response = await call("/api/me", { token: session.token });
    assert.equal(response.status, 401);
  });

  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(process.env.DATA_DIR, { recursive: true, force: true });

  const failed = results.filter((item) => !item.ok);
  for (const item of results) {
    console.log(`${item.ok ? "PASS" : "FAIL"}  ${item.name}`);
    if (!item.ok) console.error(item.error);
  }
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
