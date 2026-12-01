"use strict";

(function () {
  const ROLE_LABELS = { owner: "เจ้าของหน่วยงาน", admin: "ผู้ดูแล", member: "ผู้ใช้งาน" };

  async function request(pathname, options = {}) {
    const response = await fetch(pathname, {
      credentials: "same-origin",
      headers: { "content-type": "application/json", ...(options.headers || {}) },
      ...options
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(body.error || `request_failed_${response.status}`);
      error.status = response.status;
      throw error;
    }
    return body;
  }

  function escapeHtml(value) {
    return String(value ?? "").replace(/[&<>"']/g, (char) => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;"
    })[char]);
  }

  let toastTimer = null;
  function showToast(message) {
    const toast = document.getElementById("toast");
    toast.textContent = message;
    toast.hidden = false;
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => {
      toast.hidden = true;
    }, 3200);
  }

  function renderSettings(settings) {
    document.getElementById("lineGroupId").value = settings.lineGroupId || "";
    document.getElementById("alertEnabled").checked = Boolean(settings.alertEnabled);
    document.getElementById("webhookUrl").textContent = settings.webhookUrl;
    document.getElementById("lineTokenPreview").textContent = settings.lineTokenPreview
      ? `ค่าปัจจุบัน: ${settings.lineTokenPreview}`
      : "ยังไม่ได้ตั้งค่า";
    document.getElementById("lineSecretPreview").textContent = settings.lineSecretPreview
      ? `ค่าปัจจุบัน: ${settings.lineSecretPreview}`
      : "ยังไม่ได้ตั้งค่า";

    const badge = document.getElementById("lineStatusBadge");
    if (settings.lineConfigured && settings.alertEnabled) {
      badge.textContent = "พร้อมแจ้งเตือน";
      badge.className = "risk-badge normal";
    } else if (settings.lineConfigured) {
      badge.textContent = "ปิดแจ้งเตือนไว้";
      badge.className = "risk-badge waiting";
    } else {
      badge.textContent = "ยังไม่ได้เชื่อม LINE";
      badge.className = "risk-badge waiting";
    }
  }

  function renderMembers(members) {
    const container = document.getElementById("membersList");
    if (!members.length) {
      container.innerHTML = `<p class="muted">ยังไม่มีสมาชิกคนอื่นในหน่วยงานนี้</p>`;
      return;
    }

    container.innerHTML = members
      .map(
        (member) => `
        <div class="breakdown-row">
          <strong>${escapeHtml(member.name || member.email || member.user_id)}</strong>
          <span class="muted">${escapeHtml(ROLE_LABELS[member.role] || member.role)}${member.staff_role ? ` · ${escapeHtml(member.staff_role)}` : ""}${member.ward ? ` · ${escapeHtml(member.ward)}` : ""}</span>
        </div>`
      )
      .join("");
  }

  async function init() {
    let me;
    try {
      me = await request("api/me");
    } catch (error) {
      window.location.replace("./");
      return;
    }

    if (!me.activeOrg || !["owner", "admin"].includes(me.activeOrg.role)) {
      window.location.replace("./");
      return;
    }

    document.getElementById("activeOrgName").textContent = me.activeOrg.name;
    document.getElementById("sessionUserName").textContent = me.user.name || "";
    renderSettings(me.settings);

    const members = await request("api/org/members");
    renderMembers(members.members);

    document.getElementById("lineForm").addEventListener("submit", async (event) => {
      event.preventDefault();
      const payload = { alertEnabled: document.getElementById("alertEnabled").checked };
      const token = document.getElementById("lineToken").value.trim();
      const secret = document.getElementById("lineSecret").value.trim();
      const groupId = document.getElementById("lineGroupId").value.trim();

      if (token) payload.lineChannelAccessToken = token;
      if (secret) payload.lineChannelSecret = secret;
      payload.lineGroupId = groupId;

      try {
        const body = await request("api/org/settings", { method: "PUT", body: JSON.stringify(payload) });
        document.getElementById("lineToken").value = "";
        document.getElementById("lineSecret").value = "";
        renderSettings(body.settings);
        showToast("บันทึกการตั้งค่าแล้ว");
      } catch (error) {
        showToast("บันทึกไม่สำเร็จ กรุณาลองใหม่");
      }
    });

    document.getElementById("createInviteButton").addEventListener("click", async () => {
      try {
        const body = await request("api/org/invites", { method: "POST", body: JSON.stringify({ role: document.getElementById("inviteRole").value }) });
        document.getElementById("inviteUrl").textContent = body.inviteUrl;
        document.getElementById("inviteResult").hidden = false;
        showToast("สร้างลิงก์เชิญแล้ว ส่งให้ทีมได้เลย");
      } catch (error) {
        showToast("สร้างลิงก์เชิญไม่สำเร็จ");
      }
    });
  }

  document.addEventListener("DOMContentLoaded", init);
})();
