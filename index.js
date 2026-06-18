import "dotenv/config";
import fetch from "node-fetch";
import { parse } from "node-html-parser";
import { createClient } from "@supabase/supabase-js";
import cron from "node-cron";
import http from "http";

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);

const DOCTUS_URL = process.env.DOCTUS_URL;
const DOCTUS_USERNAME = process.env.DOCTUS_USERNAME;
const DOCTUS_PASSWORD = process.env.DOCTUS_PASSWORD;
const INTERVAL = parseInt(process.env.SYNC_INTERVAL || "5");
const HTTP_PORT = parseInt(process.env.HTTP_PORT || "3001");

let sessionCookie = "";
let isSyncing = false;
let lastLoginTime = 0;
const refreshQueue = new Map();

const PAGES = [
  { name: "DSS/DDS/HK", path: "/Attendance/Attendance",      type: "links" },
  { name: "DBS Kavur",  path: "/Attendance/AttendanceKavur", type: "table" },
];

const getISO = (d) => d.toISOString().slice(0, 10);
const getDoctusFormat = (d) => `${d.getMonth() + 1}/${d.getDate()}/${d.getFullYear()}`;
const getToday = () => getISO(new Date());
const getTodayDoctusFormat = () => getDoctusFormat(new Date());

const isValidEmpId = (s) => s && s.includes("-") && !s.includes("(") && s.length >= 4;
const isAllowedPrefix = (id) => {
  const p = id.split("-")[0].toUpperCase();
  return p === "HK" || p === "DBS";
};
const guessDept = (id) => {
  if (id.startsWith("DBS")) return "Billing";
  if (id.startsWith("HK")) return "House Keeping";
  return "General";
};

const parseTimeToMinutes = (s) => {
  if (!s) return -1;
  const m = s.match(/(\d+):(\d+)(?::\d+)?\s*([AP]M)/i);
  if (!m) return -1;
  let h = parseInt(m[1]);
  if (m[3].toUpperCase() === "PM" && h < 12) h += 12;
  if (m[3].toUpperCase() === "AM" && h === 12) h = 0;
  return h * 60 + parseInt(m[2]);
};

const getStatus = (inTime, outTime, statusText, log = []) => {
  const hasHome = log.some(p => p.area?.includes("Home Based") || p.area?.includes("wfh"));

  if (!inTime && !outTime && log.length === 0) {
    if (hasHome) return "wfh_home";
    return "no_login";
  }

  if (log.length === 0) {
    if (inTime && !outTime) return "on_time";
    if (inTime && outTime) return "not_in_seat";
    return "no_login";
  }

  const cleaned = [];
  log.forEach((l) => {
    const m = l.time.match(/(\d+):(\d+)(?::(\d+))?\s*([AP]M)/i);
    if (!m) return;
    let h = parseInt(m[1]);
    const min = parseInt(m[2]);
    const sec = m[3] ? parseInt(m[3]) : 0;
    if (m[4].toUpperCase() === "PM" && h < 12) h += 12;
    if (m[4].toUpperCase() === "AM" && h === 12) h = 0;
    const timestamp = h * 3600 + min * 60 + sec;
    const area = l.area.toLowerCase();
    const isIn = area.includes("in") && !area.endsWith("out") && !area.includes("-out");
    cleaned.push({ ...l, timestamp, isIn });
  });

  cleaned.sort((a, b) => a.timestamp - b.timestamp);

  const dedup = [];
  for (const c of cleaned) {
    const last = dedup[dedup.length - 1];
    if (last && last.isIn === c.isIn && (c.timestamp - last.timestamp) < 60) {
      dedup[dedup.length - 1] = c;
      continue;
    }
    dedup.push(c);
  }

  if (dedup.length === 0) return "no_login";

  const lastEvent = dedup[dedup.length - 1];
  const isInOffice = lastEvent.isIn;

  const firstIn = dedup.find(e => e.isIn);
  if (!firstIn) return "not_in_seat";

  const firstInMin = Math.floor(firstIn.timestamp / 60);
  let isLate = false;
  if (firstInMin >= 17 * 60) {
    isLate = firstInMin > (18 * 60 + 45);
  } else {
    isLate = firstInMin > (9 * 60 + 30);
  }

  if (isInOffice) {
    return isLate ? "late" : "on_time";
  } else {
    return "not_in_seat";
  }
};

async function fetchWithRetry(url, options = {}, retries = 3, delay = 3000) {
  for (let i = 1; i <= retries; i++) {
    try {
      return await fetch(url, { ...options, timeout: 30000 });
    } catch (err) {
      if (["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT"].includes(err.code) && i < retries) {
        await new Promise(r => setTimeout(r, delay));
        delay *= 2;
        continue;
      }
      throw err;
    }
  }
}

async function login() {
  console.log("🔐 Logging in...");
  try {
    const res1 = await fetchWithRetry(`${DOCTUS_URL}/Account/Login`, {
      headers: { "User-Agent": "Mozilla/5.0", "Accept": "text/html" },
    });
    const cookies = res1.headers.raw()["set-cookie"] || [];
    sessionCookie = cookies.map(c => c.split(";")[0]).join("; ");
    const html = await res1.text();
    const root = parse(html);
    const token = root.querySelector('input[name="__RequestVerificationToken"]')?.getAttribute("value") || "";

    const body = new URLSearchParams();
    body.append("UserName", DOCTUS_USERNAME);
    body.append("Password", DOCTUS_PASSWORD);
    body.append("__RequestVerificationToken", token);

    const res2 = await fetchWithRetry(`${DOCTUS_URL}/Account/Login`, {
      method: "POST", redirect: "manual",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "Cookie": sessionCookie, "User-Agent": "Mozilla/5.0",
        "Referer": `${DOCTUS_URL}/Account/Login`, "Accept": "text/html",
      },
      body: body.toString(),
    });

    const newCookies = res2.headers.raw()["set-cookie"] || [];
    if (newCookies.length > 0) {
      sessionCookie = [sessionCookie, ...newCookies.map(c => c.split(";")[0])].filter(Boolean).join("; ");
    }

    if (res2.status === 302 && (res2.headers.get("location") || "").includes("Attendance")) {
      console.log("✅ Login successful");
      lastLoginTime = Date.now();
      return true;
    }
    return false;
  } catch (err) {
    console.error("❌ Login error:", err.message);
    return false;
  }
}

async function ensureLoggedIn() {
  if (Date.now() - lastLoginTime > 10 * 60 * 1000 || !sessionCookie) return login();
  return true;
}

async function fetchPage(path) {
  const res = await fetchWithRetry(`${DOCTUS_URL}${path}`, {
    headers: { "Cookie": sessionCookie, "User-Agent": "Mozilla/5.0" },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const html = await res.text();
  if (html.includes("Login") && !html.includes("LogOff") && html.length < 5000) {
    throw new Error("SESSION_EXPIRED");
  }
  return html;
}

function extractFromLinks(html) {
  const root = parse(html);
  const map = new Map();
  root.querySelectorAll("a").forEach(link => {
    const href = link.getAttribute("href") || "";
    if (!href.includes("UserLoginDetails")) return;
    const empId = href.split("/UserLoginDetails/")[1]?.split("?")[0];
    const name = link.text.trim();
    if (empId && name && isValidEmpId(empId) && isAllowedPrefix(empId) && !map.has(empId)) {
      map.set(empId, { empId, name, urlId: empId, department: "", inTime: "", totalIn: "", totalOut: "" });
    }
  });
  return Array.from(map.values());
}

function extractFromTables(html) {
  const root = parse(html);
  const map = new Map();
  const empToUrlId = new Map();

  root.querySelectorAll("a").forEach(link => {
    const href = link.getAttribute("href") || "";
    const match = href.match(/KavurUserLoginDetails\/(\d+)/);
    if (!match) return;
    const urlId = match[1];
    const name = link.text.trim();
    if (!name) return;
    let row = link.parentNode;
    while (row && row.tagName !== "TR") row = row.parentNode;
    if (!row) return;
    row.querySelectorAll("td, th").forEach(cell => {
      const text = (cell.text || "").trim();
      const m = text.match(/^(DBS-\S+|HK-\S+)$/);
      if (m) empToUrlId.set(m[1], urlId);
    });
  });

  const t2 = root.querySelector("#Userdata2");
  if (t2) {
    t2.querySelectorAll("tr").forEach((row, i) => {
      if (i === 0) return;
      const c = row.querySelectorAll("td, th");
      if (c.length < 5) return;
      const empId = c[1]?.text.trim() || "";
      const name = c[2]?.text.trim() || "";
      if (!isValidEmpId(empId) || !name || !isAllowedPrefix(empId)) return;
      map.set(empId, {
        empId, name, urlId: empToUrlId.get(empId) || "",
        department: c[3]?.text.trim() || "",
        inTime: c[4]?.text.trim() || "",
        totalIn: c.length > 5 ? c[5]?.text.trim() || "" : "",
        totalOut: c.length > 6 ? c[6]?.text.trim() || "" : "",
      });
    });
  }

  const t1 = root.querySelector("#Userdata1");
  if (t1) {
    t1.querySelectorAll("tr").forEach((row, i) => {
      if (i === 0) return;
      const c = row.querySelectorAll("td, th");
      if (c.length === 1 || c.length < 4) return;
      const empId = c[0]?.text.trim() || "";
      const name = c[1]?.text.trim() || "";
      if (!isValidEmpId(empId) || !name || !isAllowedPrefix(empId)) return;
      if (map.has(empId)) {
        const existing = map.get(empId);
        if (!existing.urlId && empToUrlId.has(empId)) existing.urlId = empToUrlId.get(empId);
        return;
      }
      map.set(empId, {
        empId, name, urlId: empToUrlId.get(empId) || "",
        department: c[2]?.text.trim() || "",
        inTime: c[3]?.text.trim() || "",
        totalIn: "", totalOut: "",
      });
    });
  }
  return Array.from(map.values());
}

async function fetchDetail(empId, doctusDate, urlId = "") {
  try {
    let url;
    if (empId.startsWith("DBS-")) {
      const realId = urlId || empId.replace("DBS-", "");
      url = `${DOCTUS_URL}/Attendance/KavurUserLoginDetails/${realId}?day=${encodeURIComponent(doctusDate)}&flag=1`;
    } else {
      url = `${DOCTUS_URL}/Attendance/UserLoginDetails/${empId}?day=${encodeURIComponent(doctusDate)}&flag=1`;
    }
    const res = await fetchWithRetry(url, { headers: { "Cookie": sessionCookie, "User-Agent": "Mozilla/5.0" } });
    if (!res.ok) return null;
    const root = parse(await res.text());

    let inTime = "", outTime = "", statusText = "";
    const ud = root.querySelector("#Userdata");
    if (ud) {
      const rows = ud.querySelectorAll("tr");
      if (rows.length > 1) {
        const c = rows[1].querySelectorAll("td");
        inTime = c[1]?.text.trim() || "";
        outTime = c[2]?.text.trim() || "";
        statusText = c[3]?.text.trim() || "";
      }
    }
    const logs = [];
    const ud1 = root.querySelector("#Userdata1");
    if (ud1) {
      ud1.querySelectorAll("tr").forEach((row, i) => {
        if (i === 0) return;
        const c = row.querySelectorAll("td");
        if (c.length >= 2) logs.push({ time: c[0].text.trim(), area: c[1].text.trim() });
      });
    }
    return { inTime, outTime, statusText, punchLog: logs };
  } catch {
    return null;
  }
}

async function refreshSingleEmployee(empId) {
  if (refreshQueue.has(empId)) return refreshQueue.get(empId);

  const promise = (async () => {
    try {
      if (!(await ensureLoggedIn())) return { success: false, message: "Doctus login failed" };

      const { data: emp } = await supabase.from("employees").select("id, name, department, doctus_url_id").eq("id", empId).single();
      if (!emp) return { success: false, message: "Employee not found" };

      const todayStr = getToday();
      const doctusDate = getTodayDoctusFormat();
      const syncTime = new Date().toLocaleTimeString("en-US", { hour12: false });

      const detail = await fetchDetail(emp.id, doctusDate, emp.doctus_url_id);
      if (!detail) return { success: false, message: "Could not fetch from Doctus" };

      const status = getStatus(detail.inTime, detail.outTime, detail.statusText, detail.punchLog);

      const inCount = detail.punchLog.filter(p => {
        const a = p.area.toLowerCase();
        return a.includes("in") && !a.endsWith("out") && !a.includes("-out");
      }).length;
      const outCount = detail.punchLog.filter(p => p.area.toLowerCase().includes("out")).length;

      if (Math.abs(inCount - outCount) > 1 && detail.punchLog.length > 0) {
        await supabase.from("notifications").insert([
          {
            for_role: "admin",
            title: `⚠️ Punch Mismatch: ${emp.name}`,
            body: `${emp.id} has ${inCount} IN vs ${outCount} OUT punches. Please verify.`,
            time: new Date().toISOString().slice(0, 16).replace("T", " "),
            read: false,
          },
          {
            for_role: "employee",
            for_emp: emp.id,
            title: `⚠️ Punch Mismatch Detected`,
            body: `Your punches today: ${inCount} IN vs ${outCount} OUT. Please verify with security if needed.`,
            time: new Date().toISOString().slice(0, 16).replace("T", " "),
            read: false,
          },
        ]);
      }

      await supabase.from("punches").upsert({
        id: `${emp.id}_${todayStr}`,
        emp_id: emp.id,
        name: emp.name,
        date: todayStr,
        in_time: detail.inTime || "",
        out_time: detail.outTime || "",
        status,
        department: emp.department || "General",
        total_in: "", total_out: "",
        punch_log: detail.punchLog.slice(0, 30),
        synced_at: `${todayStr} ${syncTime}`,
      });

      return { success: true, message: `Updated! Status: ${status} (${inCount}in/${outCount}out)` };
    } catch (err) {
      return { success: false, message: err.message };
    } finally {
      setTimeout(() => refreshQueue.delete(empId), 2000);
    }
  })();

  refreshQueue.set(empId, promise);
  return promise;
}

async function saveEmployeeIfNew(emp, existing) {
  const isNew = !existing.has(emp.empId.toUpperCase());

  const payload = {
    id: emp.empId,
    name: emp.name,
    department: emp.department || guessDept(emp.empId),
    doctus_url_id: emp.urlId || null,
    type: "Full-Time",
    active: true,
    role: "employee",
  };

  if (isNew) {
    payload.joining_date = getToday();
    payload.leave_quota = { "Casual Leave": 12, "Loss of Pay": 999 };
    payload.password = "Welcome@2026";
    payload.password_changed = false;
  }

  await supabase.from("employees").upsert(payload);

  if (isNew) {
    existing.add(emp.empId.toUpperCase());

    await supabase.from("notifications").insert([
      {
        for_role: "admin",
        title: `👤 New Employee Auto-Added`,
        body: `${emp.name} (${emp.empId}) was detected on Doctus and added to HRMS. Department: ${emp.department || guessDept(emp.empId)}. Default password: Welcome@2026`,
        time: new Date().toISOString().slice(0, 16).replace("T", " "),
        read: false,
      }
    ]);

    await supabase.from("audit").insert({
      user_name: "Doctus Sync",
      action: "CREATED",
      target: `New employee auto-imported: ${emp.empId} - ${emp.name}`,
      time: new Date().toISOString().slice(0, 16).replace("T", " "),
    });

    console.log(`   ➕ NEW: ${emp.empId} - ${emp.name}`);
    return true;
  }

  return false;
}

async function fastSync() {
  if (isSyncing) return;
  isSyncing = true;
  try {
    if (!(await ensureLoggedIn())) { isSyncing = false; return; }
    const todayStr = getToday();

    const { data: todayHoliday } = await supabase
      .from("holidays")
      .select("*")
      .eq("date", todayStr)
      .limit(1);

    if (todayHoliday && todayHoliday.length > 0) {
      console.log(`🎉 Today is a holiday: ${todayHoliday[0].title}. Skipping sync.`);
      isSyncing = false;
      return;
    }

    const todayDate = new Date();
    if (todayDate.getDay() === 0) {
      console.log(`🌅 Today is Sunday. Skipping sync.`);
      isSyncing = false;
      return;
    }

    const syncTime = new Date().toLocaleTimeString("en-US", { hour12: false });

    const { data: empRows } = await supabase.from("employees").select("id, department");
    const existing = new Set((empRows || []).map(r => r.id.toUpperCase()));
    const deptMap = new Map((empRows || []).map(r => [r.id.toUpperCase(), r.department || "General"]));

    const toUpsert = [];
    let totalImported = 0;

    for (const page of PAGES) {
      try {
        let html;
        try { html = await fetchPage(page.path); }
        catch (e) { if (e.message === "SESSION_EXPIRED") { await login(); html = await fetchPage(page.path); } else throw e; }
        const emps = page.type === "links" ? extractFromLinks(html) : extractFromTables(html);

        for (const e of emps) {
          if (await saveEmployeeIfNew(e, existing)) {
            totalImported++;
            deptMap.set(e.empId.toUpperCase(), e.department || guessDept(e.empId));
          }
        }

        for (const e of emps) {
          const dept = deptMap.get(e.empId.toUpperCase()) || guessDept(e.empId);
          const status = getStatus(e.inTime || "", "", "", []);
          toUpsert.push({
            id: `${e.empId}_${todayStr}`, emp_id: e.empId, name: e.name,
            date: todayStr, in_time: e.inTime || "", out_time: "",
            status, department: dept,
            total_in: e.totalIn || "", total_out: e.totalOut || "",
            punch_log: [], synced_at: `${todayStr} ${syncTime}`,
          });
        }
      } catch (err) { console.error(`❌ ${page.name}: ${err.message}`); }
    }

    if (toUpsert.length > 0) {
      for (let i = 0; i < toUpsert.length; i += 100) {
        await supabase.from("punches").upsert(toUpsert.slice(i, i + 100));
      }
    }

    console.log(`⚡ ${new Date().toLocaleTimeString()} — ${toUpsert.length} synced (+${totalImported} new)`);
  } catch (err) { console.error("❌ Sync error:", err.message); }
  finally { isSyncing = false; }
}

async function deepSync() {
  if (isSyncing) return;
  isSyncing = true;
  console.log("\n🔬 Deep sync starting...");
  try {
    if (!(await ensureLoggedIn())) { isSyncing = false; return; }
    const todayStr = getToday();
    const doctusDate = getTodayDoctusFormat();
    const syncTime = new Date().toLocaleTimeString("en-US", { hour12: false });

    const { data: empRows } = await supabase.from("employees").select("id, name, department, doctus_url_id");
    const allEmps = (empRows || []).filter(r => isAllowedPrefix(r.id)).map(r => ({
      empId: r.id, name: r.name, dept: r.department || guessDept(r.id), urlId: r.doctus_url_id || "",
    }));

    console.log(`   Processing ${allEmps.length} employees...`);
    let updated = 0;

    for (let i = 0; i < allEmps.length; i += 5) {
      const batch = allEmps.slice(i, i + 5);
      const toUpdate = [];
      await Promise.all(batch.map(async ({ empId, name, dept, urlId }) => {
        const detail = await fetchDetail(empId, doctusDate, urlId);
        if (!detail) return;
        const status = getStatus(detail.inTime, detail.outTime, detail.statusText, detail.punchLog);
        toUpdate.push({
          id: `${empId}_${todayStr}`, emp_id: empId, name, date: todayStr,
          in_time: detail.inTime || "", out_time: detail.outTime || "",
          status, department: dept, total_in: "", total_out: "",
          punch_log: detail.punchLog.slice(0, 30),
          synced_at: `${todayStr} ${syncTime}`,
        });
        updated++;
      }));
      if (toUpdate.length > 0) await supabase.from("punches").upsert(toUpdate);
      await new Promise(r => setTimeout(r, 300));
      process.stdout.write(`\r   📊 ${Math.min(i + 5, allEmps.length)}/${allEmps.length}`);
    }
    console.log(`\n   ✅ Deep sync done — ${updated} updated`);
  } catch (err) { console.error("\n❌ Deep sync error:", err.message); }
  finally { isSyncing = false; }
}

const httpServer = http.createServer(async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, GET, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") { res.writeHead(200); res.end(); return; }

  if (req.method === "POST" && req.url.startsWith("/refresh/")) {
    const empId = decodeURIComponent(req.url.replace("/refresh/", ""));
    const result = await refreshSingleEmployee(empId);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(result));
    return;
  }

  if (req.method === "POST" && req.url === "/refresh-all") {
    fastSync();
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ success: true, message: "Full sync triggered" }));
    return;
  }

  if (req.method === "GET" && req.url === "/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ status: "ok", lastLogin: lastLoginTime }));
    return;
  }

  res.writeHead(404);
  res.end("Not found");
});

httpServer.listen(HTTP_PORT, () => {
  console.log(`🌐 HTTP server listening on port ${HTTP_PORT}`);
  console.log(`   POST /refresh/:empId   → refresh single employee`);
  console.log(`   POST /refresh-all      → trigger full sync`);
  console.log(`   GET  /health           → server status`);
});

console.log("🟢 Doctus → Supabase Sync Server");
console.log(`   Fast sync: every ${INTERVAL} minutes`);
console.log(`   Deep sync: every 15 minutes`);

(async () => {
  await fastSync();
  await new Promise(r => setTimeout(r, 10000));
  await deepSync();
})();

cron.schedule(`*/${INTERVAL} * * * *`, fastSync);
cron.schedule("*/15 * * * *", deepSync);