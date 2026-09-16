"use strict";

// A blank page tells a nurse nothing. Anything that stops the app from starting has to end up
// on screen instead, together with the one action that fixes most of them.
(function () {
  const BOOT_TIMEOUT_MS = 10000;
  let started = Date.now();
  let settled = false;

  function element(id) {
    return document.getElementById(id);
  }

  function showProblem(title, detail) {
    settled = true;
    const screen = element("bootScreen");
    if (!screen || screen.hidden) return;
    const titleEl = element("bootTitle");
    const detailEl = element("bootDetail");
    const errorEl = element("bootError");
    const button = element("bootResetButton");
    if (titleEl) titleEl.textContent = title;
    if (detailEl) detailEl.textContent = "กดปุ่มด้านล่างเพื่อล้างข้อมูลเก่าในเครื่องแล้วเปิดใหม่ (ต้องเข้าสู่ระบบอีกครั้ง)";
    if (button) button.hidden = false;
    if (errorEl && detail) {
      errorEl.hidden = false;
      errorEl.textContent = String(detail).slice(0, 300);
    }
  }

  window.NewbornBoot = {
    ready() {
      settled = true;
      const screen = element("bootScreen");
      if (screen) screen.hidden = true;
    }
  };

  window.addEventListener("error", (event) => {
    showProblem("เปิดระบบไม่สำเร็จ", event.message || (event.error && event.error.message));
  });

  window.addEventListener("unhandledrejection", (event) => {
    showProblem("เปิดระบบไม่สำเร็จ", event.reason && (event.reason.message || event.reason));
  });

  window.addEventListener("DOMContentLoaded", () => {
    window.setTimeout(() => {
      if (!settled) showProblem("ระบบเปิดช้าผิดปกติ", `รอมาแล้ว ${Math.round((Date.now() - started) / 1000)} วินาที`);
    }, BOOT_TIMEOUT_MS);

    const button = element("bootResetButton");
    if (!button) return;
    button.addEventListener("click", async () => {
      button.disabled = true;
      button.textContent = "กำลังล้าง…";
      try {
        if ("serviceWorker" in navigator) {
          const registrations = await navigator.serviceWorker.getRegistrations();
          await Promise.all(registrations.map((registration) => registration.unregister()));
        }
        if (window.caches) {
          const keys = await caches.keys();
          await Promise.all(keys.map((key) => caches.delete(key)));
        }
      } catch (error) {
        // fall through to the reload regardless: a stale page is what we are escaping
      }
      window.location.replace(window.location.pathname + "?fresh=" + Date.now());
    });
  });
})();
