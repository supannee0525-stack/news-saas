"use strict";

// Daily snapshot of the live SQLite database. Uses SQLite's online backup API
// (via better-sqlite3's db.backup()) so a snapshot is never taken mid-write,
// even while the app is serving real traffic.

const fs = require("node:fs");
const path = require("node:path");
const Database = require("better-sqlite3");

const config = require("../src/config");

const BACKUP_DIR = "/root/backups/newborn-news-saas";
const KEEP_DAYS = 14;

function timestamp() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

async function main() {
  const sourcePath = path.join(config.dataDir, "newborn-news-saas.sqlite");
  if (!fs.existsSync(sourcePath)) {
    console.error("no database found at", sourcePath);
    process.exit(1);
  }

  fs.mkdirSync(BACKUP_DIR, { recursive: true, mode: 0o700 });
  const destPath = path.join(BACKUP_DIR, `newborn-news-saas-${timestamp()}.sqlite`);

  const db = new Database(sourcePath, { readonly: true });
  try {
    await db.backup(destPath);
  } finally {
    db.close();
  }
  fs.chmodSync(destPath, 0o600);
  console.log("backed up to", destPath);

  const cutoff = Date.now() - KEEP_DAYS * 24 * 60 * 60 * 1000;
  const removed = [];
  for (const name of fs.readdirSync(BACKUP_DIR)) {
    if (!name.startsWith("newborn-news-saas-") || !name.endsWith(".sqlite")) continue;
    const filePath = path.join(BACKUP_DIR, name);
    if (fs.statSync(filePath).mtimeMs < cutoff) {
      fs.unlinkSync(filePath);
      removed.push(name);
    }
  }
  if (removed.length) console.log("pruned", removed.length, "backups older than", KEEP_DAYS, "days");
}

main().catch((error) => {
  console.error("backup failed:", error);
  process.exit(1);
});
