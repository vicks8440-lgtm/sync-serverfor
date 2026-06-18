import "dotenv/config";
import fetch from "node-fetch";
import { parse } from "node-html-parser";
import { initializeApp, cert } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";

// ─── Firebase Setup ────────────────────────────────────────────────────────
initializeApp({
  credential: cert({
    projectId:   process.env.FIREBASE_PROJECT_ID,
    clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
    privateKey:  process.env.FIREBASE_PRIVATE_KEY?.replace(/\\n/g, "\n"),
  }),
});

const db = getFirestore();

// ─── Config ────────────────────────────────────────────────────────────────
const DOCTUS_URL      = process.env.DOCTUS_URL;
const DOCTUS_USERNAME = process.env.DOCTUS_USERNAME;
const DOCTUS_PASSWORD = process.env.DOCTUS_PASSWORD;

let sessionCookie = "";

// ─── Pages To Scrape ───────────────────────────────────────────────────────
const PAGES = [
  { name: "DSS/DDS/HK", path: "/Attendance/Attendance",      type: "links" },
  { name: "DBS Kavur",  path: "/Attendance/AttendanceKavur", type: "table" },
];

// ─── Helpers ───────────────────────────────────────────────────────────────
const isValidEmpId = (str) =>
  str && str.includes("-") && !str.includes("(") && str.length >= 4;

const parseTimeToMinutes = (timeStr) => {
  if (!timeStr) return -1;
  const m = timeStr.match(/(\d+):(\d+)(?::\d+)?\s*([AP]M)/i);
  if (!m) return -1;
  let hour = parseInt(m[1]);
  const min = parseInt(m[2]);
  if (m[3].toUpperCase() === "PM" && hour < 12) hour += 12;
  if (m[3].toUpperCase() === "AM" && hour === 12) hour = 0;
  return hour * 60 + min;
};

const getStatus = (inTime, outTime, statusText, punchLog = []) => {
  const hasHome = punchLog.some(p =>
    p.area?.includes("Home Based") || p.area?.includes("wfh")
  );
  if (!inTime && !outTime) {
    if (hasHome) return "wfh_home";
    if (punchLog.some(p => p.area?.includes("Office Login"))) return "wfh_home";
    return "no_login";
  }
  if (statusText === "Inside Office") {
    const mins = parseTimeToMinutes(inTime);
    if (mins < 0) return "on_time";
    return mins > (9 * 60 + 30) ? "late" : "on_time";
  }
  if (inTime && outTime) return "not_in_seat";
  const mins = parseTimeToMinutes(inTime);
  if (mins < 0) return "on_time";
  return mins > (9 * 60 + 30) ? "late" : "on_time";
};

// ─── Generate Last 90 Days ─────────────────────────────────────────────────
function getLast90Days() {
  const dates = [];
  const today = new Date();

  for (let i = 1; i <= 90; i++) {
    const d = new Date(today);
    d.setDate(d.getDate() - i);

    // Skip Sundays (0 = Sunday)
    if (d.getDay() === 0) continue;

    const isoDate    = d.toISOString().slice(0, 10);
    const doctusDate = `${d.getMonth() + 1}/${d.getDate()}/${d.getFullYear()}`;

    dates.push({ isoDate, doctusDate });
  }

  // Oldest first
  return dates.reverse();
}

// ─── Login ─────────────────────────────────────────────────────────────────
async function login() {
  console.log("🔐 Logging in...");

  const loginPageRes = await fetch(`${DOCTUS_URL}/Account/Login`, {
    headers: {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
      "Accept":     "text/html",
    },
  });

  const rawCookies = loginPageRes.headers.raw()["set-cookie"] || [];
  sessionCookie    = rawCookies.map(c => c.split(";")[0]).join("; ");

  const html  = await loginPageRes.text();
  const root  = parse(html);
  const token = root
    .querySelector('input[name="__RequestVerificationToken"]')
    ?.getAttribute("value") || "";

  const body = new URLSearchParams();
  body.append("UserName", DOCTUS_USERNAME);
  body.append("Password", DOCTUS_PASSWORD);
  body.append("__RequestVerificationToken", token);

  const loginRes = await fetch(`${DOCTUS_URL}/Account/Login`, {
    method:   "POST",
    redirect: "manual",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "Cookie":       sessionCookie,
      "User-Agent":   "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
      "Referer":      `${DOCTUS_URL}/Account/Login`,
      "Accept":       "text/html",
    },
    body: body.toString(),
  });

  const newCookies = loginRes.headers.raw()["set-cookie"] || [];
  if (newCookies.length > 0) {
    const all = [sessionCookie, ...newCookies.map(c => c.split(";")[0])];
    sessionCookie = all.filter(Boolean).join("; ");
  }

  const location = loginRes.headers.get("location") || "";
  if (loginRes.status === 302 && location.includes("Attendance")) {
    console.log("✅ Login successful!");
    return true;
  }

  console.error("❌ Login failed");
  return false;
}

// ─── Fetch Page ─────────────────────────────────────────────────────────────
async function fetchPage(path) {
  const res = await fetch(`${DOCTUS_URL}${path}`, {
    headers: { "Cookie": sessionCookie, "User-Agent": "Mozilla/5.0" },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

// ─── Extract Employees From Links ──────────────────────────────────────────
function extractFromLinks(html) {
  const root = parse(html);
  const map  = new Map();

  root.querySelectorAll("a").forEach(link => {
    const href  = link.getAttribute("href") || "";
    if (!href.includes("UserLoginDetails")) return;
    const empId = href.split("/UserLoginDetails/")[1]?.split("?")[0];
    const name  = link.text.trim();
    if (empId && name && isValidEmpId(empId) && !map.has(empId)) {
      map.set(empId, { empId, name, department: "" });
    }
  });

  return Array.from(map.values());
}

// ─── Extract Employees From Tables ─────────────────────────────────────────
function extractFromTables(html) {
  const root = parse(html);
  const map  = new Map();

  const userdata2 = root.querySelector("#Userdata2");
  if (userdata2) {
    userdata2.querySelectorAll("tr").forEach((row, i) => {
      if (i === 0) return;
      const cells = row.querySelectorAll("td, th");
      if (cells.length < 5) return;
      const empId = cells[1]?.text.trim() || "";
      const name  = cells[2]?.text.trim() || "";
      if (!isValidEmpId(empId) || !name) return;
      map.set(empId, {
        empId, name,
        department: cells[3]?.text.trim() || "",
      });
    });
  }

  const userdata1 = root.querySelector("#Userdata1");
  if (userdata1) {
    userdata1.querySelectorAll("tr").forEach((row, i) => {
      if (i === 0) return;
      const cells = row.querySelectorAll("td, th");
      if (cells.length === 1) return;
      if (cells.length < 4) return;
      const empId = cells[0]?.text.trim() || "";
      const name  = cells[1]?.text.trim() || "";
      if (!isValidEmpId(empId) || !name || map.has(empId)) return;
      map.set(empId, {
        empId, name,
        department: cells[2]?.text.trim() || "",
      });
    });
  }

  return Array.from(map.values());
}

// ─── Fetch Employee Detail For A Specific Date ──────────────────────────────
async function fetchDetail(empId, doctusDate) {
  const url = `${DOCTUS_URL}/Attendance/UserLoginDetails/${empId}?day=${encodeURIComponent(doctusDate)}&flag=1`;

  const res = await fetch(url, {
    headers: { "Cookie": sessionCookie, "User-Agent": "Mozilla/5.0" },
  });
  if (!res.ok) return null;

  const root     = parse(await res.text());
  let inTime     = "";
  let outTime    = "";
  let statusText = "";

  const userdata = root.querySelector("#Userdata");
  if (userdata) {
    const rows = userdata.querySelectorAll("tr");
    if (rows.length > 1) {
      const cells = rows[1].querySelectorAll("td");
      inTime     = cells[1]?.text.trim() || "";
      outTime    = cells[2]?.text.trim() || "";
      statusText = cells[3]?.text.trim() || "";
    }
  }

  const punchLog  = [];
  const userdata1 = root.querySelector("#Userdata1");
  if (userdata1) {
    userdata1.querySelectorAll("tr").forEach((row, i) => {
      if (i === 0) return;
      const cells = row.querySelectorAll("td");
      if (cells.length >= 2) {
        punchLog.push({
          time: cells[0].text.trim(),
          area: cells[1].text.trim(),
        });
      }
    });
  }

  return { inTime, outTime, statusText, punchLog };
}

// ─── Check If Already Synced ────────────────────────────────────────────────
async function getAlreadySyncedDates() {
  console.log("🔍 Checking already synced dates...");
  const snap  = await db.collection("punches").get();
  const dates = new Set();
  snap.docs.forEach(d => {
    const date = d.data().date;
    if (date) dates.add(date);
  });
  console.log(`📅 Already have data for ${dates.size} dates`);
  return dates;
}

// ─── Save Punch To Firestore ────────────────────────────────────────────────
async function savePunch(empId, name, dept, isoDate, inTime, outTime, statusText, punchLog, syncTime) {
  const status = getStatus(inTime, outTime, statusText, punchLog);

  await db.collection("punches").doc(`${empId}_${isoDate}`).set({
    empId,
    name,
    date:       isoDate,
    inTime:     inTime  || "",
    outTime:    outTime || "",
    status,
    department: dept,
    punchLog:   punchLog.slice(0, 20),
    syncedAt:   syncTime,
  });
}

// ─── Process One Day ────────────────────────────────────────────────────────
async function processDay(isoDate, doctusDate, allEmployees, deptMap) {
  const syncTime = `${isoDate} imported`;
  let   synced   = 0;
  let   skipped  = 0;

  // Process in batches of 3 to be gentle on the server
  for (let i = 0; i < allEmployees.length; i += 3) {
    const batch = allEmployees.slice(i, i + 3);

    await Promise.all(batch.map(async ({ empId, name, department }) => {
      try {
        const detail = await fetchDetail(empId, doctusDate);
        if (!detail) { skipped++; return; }

        const dept = deptMap.get(empId.toUpperCase()) || department || "General";

        await savePunch(
          empId, name, dept, isoDate,
          detail.inTime,
          detail.outTime,
          detail.statusText,
          detail.punchLog,
          syncTime
        );

        synced++;
      } catch (err) {
        skipped++;
      }
    }));

    // Delay between batches to avoid rate limiting
    await new Promise(r => setTimeout(r, 500));
  }

  return { synced, skipped };
}

// ─── Main Import ────────────────────────────────────────────────────────────
async function importHistory() {
  console.log("═".repeat(55));
  console.log("📦 DOCTUS HISTORY IMPORT — Last 90 Days");
  console.log("═".repeat(55));
  console.log(`   Target: ${DOCTUS_URL}`);
  console.log(`   User:   ${DOCTUS_USERNAME}`);
  console.log("");

  // Login
  const ok = await login();
  if (!ok) {
    console.error("❌ Cannot login — check credentials");
    process.exit(1);
  }

  // Get all dates to import
  const dates = getLast90Days();
  console.log(`\n📅 Dates to import: ${dates.length} days (skipping Sundays)`);

  // Check which dates already have data
  const alreadySynced = await getAlreadySyncedDates();
  const datesToImport = dates.filter(d => !alreadySynced.has(d.isoDate));
  console.log(`📅 Already imported: ${dates.length - datesToImport.length} days`);
  console.log(`📅 Need to import:   ${datesToImport.length} days`);

  if (datesToImport.length === 0) {
    console.log("\n✅ All dates already imported! Nothing to do.");
    process.exit(0);
  }

  // Get today's employee list from both pages
  console.log("\n👥 Fetching employee list...");

  const allEmployees = new Map();

  for (const page of PAGES) {
    try {
      const html = await fetchPage(page.path);
      const emps = page.type === "links"
        ? extractFromLinks(html)
        : extractFromTables(html);

      emps.forEach(e => {
        if (!allEmployees.has(e.empId)) {
          allEmployees.set(e.empId, e);
        }
      });

      console.log(`   ${page.name}: ${emps.length} employees`);
    } catch (err) {
      console.error(`   ❌ ${page.name}: ${err.message}`);
    }
  }

  const employees = Array.from(allEmployees.values());
  console.log(`   Total: ${employees.length} employees`);

  // Get department map from Firestore
  const empSnap = await db.collection("employees").get();
  const deptMap = new Map();
  empSnap.docs.forEach(d =>
    deptMap.set(d.id.toUpperCase(), d.data().department || "General")
  );

  // Process each date
  console.log("\n🚀 Starting import...\n");

  let totalSynced  = 0;
  let totalSkipped = 0;
  let daysImported = 0;

  for (const { isoDate, doctusDate } of datesToImport) {
    const dayName = new Date(isoDate + "T00:00:00").toLocaleDateString("en-US", {
      weekday: "short", month: "short", day: "numeric",
    });

    process.stdout.write(`  📅 ${dayName} (${isoDate})... `);

    try {
      // Re-login every 20 days to keep session fresh
      if (daysImported > 0 && daysImported % 20 === 0) {
        process.stdout.write("\n  🔄 Refreshing session... ");
        await login();
      }

      const { synced, skipped } = await processDay(
        isoDate, doctusDate, employees, deptMap
      );

      totalSynced  += synced;
      totalSkipped += skipped;
      daysImported++;

      console.log(`✅ ${synced} synced`);

      // Save progress to Firestore
      await db.collection("syncStatus").doc("historyImport").set({
        lastImportedDate: isoDate,
        totalDays:        daysImported,
        totalSynced,
        updatedAt:        new Date().toISOString(),
      });

      // Small delay between days
      await new Promise(r => setTimeout(r, 1000));

    } catch (err) {
      console.log(`❌ Error: ${err.message}`);
    }
  }

  // Done!
  console.log("\n" + "═".repeat(55));
  console.log("✅ HISTORY IMPORT COMPLETE!");
  console.log(`   Days imported:  ${daysImported}`);
  console.log(`   Records synced: ${totalSynced}`);
  console.log(`   Skipped:        ${totalSkipped}`);
  console.log("═".repeat(55));

  process.exit(0);
}

// ─── Run ───────────────────────────────────────────────────────────────────
importHistory().catch(err => {
  console.error("❌ Fatal error:", err.message);
  process.exit(1);
});