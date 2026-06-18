import "dotenv/config";
import { createClient } from "@supabase/supabase-js";

console.log("=== ENVIRONMENT CHECK ===");
console.log("SUPABASE_URL:", process.env.SUPABASE_URL);
console.log("SERVICE_KEY length:", process.env.SUPABASE_SERVICE_KEY?.length || "NOT SET");
console.log("SERVICE_KEY first 30:", process.env.SUPABASE_SERVICE_KEY?.substring(0, 30) || "NOT SET");

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_KEY
);

console.log("\n=== TEST 1: Read employees ===");
const { data, error, count } = await supabase
  .from("employees")
  .select("*", { count: "exact" });

console.log("Error:", error);
console.log("Total count:", count);
console.log("Data length:", data?.length);
console.log("First 3:", data?.slice(0, 3));

console.log("\n=== TEST 2: Read HK + DBS only ===");
const { data: filtered } = await supabase
  .from("employees")
  .select("id, name, department")
  .or("id.like.HK-%,id.like.DBS-%");

console.log("HK + DBS count:", filtered?.length);
console.log("First 5:", filtered?.slice(0, 5));

process.exit(0);