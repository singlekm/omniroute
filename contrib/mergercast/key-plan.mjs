import { readFileSync } from "node:fs";
import { buildKeyPlan } from "./gateway.mjs";

try {
  if (!process.argv[2]) throw new Error("policy path required");
  const plan = buildKeyPlan(JSON.parse(readFileSync(process.argv[2], "utf8")));
  console.log(JSON.stringify(plan, null, 2));
} catch {
  console.error("Policy plan rejected. Check the policy path, schema and route approvals.");
  process.exitCode = 1;
}
