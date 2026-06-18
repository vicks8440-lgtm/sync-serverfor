import "dotenv/config";
import fetch from "node-fetch";
import { parse } from "node-html-parser";

const DOCTUS_URL      = process.env.DOCTUS_URL;
const DOCTUS_USERNAME = process.env.DOCTUS_USERNAME;
const DOCTUS_PASSWORD = process.env.DOCTUS_PASSWORD;

let sessionCookie = "";

async function login() {
  const res1 = await fetch(`${DOCTUS_URL}/Account/Login`, {
    headers: { "User-Agent": "Mozilla/5.0" },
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

  const res2 = await fetch(`${DOCTUS_URL}/Account/Login`, {
    method: "POST", redirect: "manual",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "Cookie": sessionCookie,
      "User-Agent": "Mozilla/5.0",
      "Referer": `${DOCTUS_URL}/Account/Login`,
    },
    body: body.toString(),
  });

  const newCookies = res2.headers.raw()["set-cookie"] || [];
  if (newCookies.length > 0) {
    sessionCookie = [sessionCookie, ...newCookies.map(c => c.split(";")[0])].filter(Boolean).join("; ");
  }
  console.log("✅ Logged in");
}

await login();

const numericId = "135";
const url = `${DOCTUS_URL}/Attendance/KavurUserLoginDetails/${numericId}?day=${encodeURIComponent("6/17/2026")}&flag=1`;
console.log(`\n📡 Fetching: ${url}`);

const res = await fetch(url, {
  headers: { "Cookie": sessionCookie, "User-Agent": "Mozilla/5.0" },
});

const html = await res.text();
const root = parse(html);

const userdata = root.querySelector("#Userdata");
if (userdata) {
  console.log("\n=== Userdata Table ===");
  userdata.querySelectorAll("tr").forEach((row, i) => {
    const cells = row.querySelectorAll("td, th");
    const txt = Array.from(cells).map(c => c.text.trim()).join(" | ");
    console.log(`Row ${i}: ${txt}`);
  });
}

const userdata1 = root.querySelector("#Userdata1");
if (userdata1) {
  console.log("\n=== Userdata1 (Punch Log) ===");
  userdata1.querySelectorAll("tr").forEach((row, i) => {
    const cells = row.querySelectorAll("td");
    if (cells.length >= 2) {
      console.log(`${cells[0].text.trim()} | ${cells[1].text.trim()}`);
    }
  });
}

process.exit(0);