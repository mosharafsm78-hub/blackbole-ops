// Runs on Vercel after the Convex functions are deployed.
// One-time jobs listed in one-time-resets.json — each runs once, tracked in the Convex env ONE_TIME_RESETS_DONE.
import { execSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { randomBytes } from "node:crypto"

// Vercel (cloud deploy key) or the self-hosted Convex on the VPS (its own URL + admin key).
if (!process.env.CONVEX_DEPLOY_KEY && !process.env.CONVEX_SELF_HOSTED_URL) process.exit(0)
const run = (cmd) => execSync(cmd, { stdio: ["ignore", "pipe", "pipe"] }).toString().trim()
const get = (name) => { try { return run(`npx convex env get ${name}`) } catch { return "" } }

// Token for the read-only /health check (server CPU, memory, disk; no business data). Made once, kept in the
// Convex env HEALTH_TOKEN; the owner can read it in Ops (health:token). Clear the env value to get a new one.
if (!get("HEALTH_TOKEN")) {
  try {
    execSync(`npx convex env set HEALTH_TOKEN -- ${randomBytes(24).toString("hex")}`, { stdio: ["ignore", "pipe", "pipe"] })
    console.log("Health check token created")
  } catch (e) { console.log(`Health check token not created: ${e.message}`) }
}

const jobs = JSON.parse(readFileSync(new URL("./one-time-resets.json", import.meta.url), "utf8"))
const done = new Set(get("ONE_TIME_RESETS_DONE").split(",").filter(Boolean))
for (const j of jobs) {
  if (done.has(j.id)) continue
  try {
    const out = run(`npx convex run ${j.fn} ${JSON.stringify(JSON.stringify(j.args ?? {}))}`)
    console.log(`One-time job ${j.id}: ${out}`)
    done.add(j.id)
    execSync(`npx convex env set ONE_TIME_RESETS_DONE -- ${JSON.stringify([...done].join(","))}`, { stdio: "inherit" })
  } catch (e) {
    console.log(`One-time job ${j.id} failed: ${e.message}`)
  }
}
