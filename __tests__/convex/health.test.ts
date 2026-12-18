import { convexTest } from "convex-test"
import { afterEach, describe, expect, it, vi } from "vitest"
import schema from "../../convex/schema"
import { api } from "../../convex/_generated/api"
import { healthStatus } from "../../convex/health"

const makeT = () => convexTest(schema, import.meta.glob("../../convex/**/*.*s"))
const TOKEN = "a".repeat(48)

describe("health check", () => {
  afterEach(() => vi.unstubAllEnvs())

  it("refuses without the right token", async () => {
    vi.stubEnv("HEALTH_TOKEN", TOKEN)
    const t = makeT()
    expect((await t.fetch("/health")).status).toBe(401)
    expect((await t.fetch("/health?token=wrong")).status).toBe(401)
  })

  it("refuses when no token is set up", async () => {
    const t = makeT()
    expect((await t.fetch("/health?token=")).status).toBe(401)
  })

  it("answers server numbers only, with a status", async () => {
    vi.stubEnv("HEALTH_TOKEN", TOKEN)
    const t = makeT()
    const res = await t.fetch(`/health?token=${TOKEN}`)
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(["ok", "warn", "alert"]).toContain(body.status)
    expect(body.cores).toBeGreaterThan(0)
    expect(typeof body.sampleQueryMs).toBe("number")
    expect(Object.keys(body).sort()).toEqual(
      ["at", "cores", "cpuPercent", "diskTotalGb", "diskUsedPercent", "levels", "load1", "load15", "load5", "memTotalGb", "memUsedPercent", "reasons", "sampleQueryMs", "status", "tookMs", "uptimeHours"].sort(),
    )
    const viaHeader = await t.fetch("/health", { headers: { "X-Health-Token": TOKEN } })
    expect(viaHeader.status).toBe(200)
  })

  it("gives the token to the owner only", async () => {
    vi.stubEnv("HEALTH_TOKEN", TOKEN)
    const t = makeT()
    expect(await t.query(api.health.token, {})).toBeNull()
    const userId = await t.run((ctx) => ctx.db.insert("users", { email: "emon@blackbole.com" }))
    const as = t.withIdentity({ subject: `${userId}|s1` })
    await as.mutation(api.team.claim, { name: "Emon" })
    expect(await as.query(api.health.token, {})).toBe(TOKEN)
  })

  it("rates the numbers against the warning levels", () => {
    const base = { cpuPercent: 20, cores: 2, load5: 0.6, memUsedPercent: 80, diskUsedPercent: 31 }
    expect(healthStatus(base, 150).status).toBe("ok")
    expect(healthStatus({ ...base, memUsedPercent: 93 }, 150)).toEqual({ status: "warn", reasons: ["memUsedPercent 93"] })
    expect(healthStatus({ ...base, load5: 3.2 }, 150).status).toBe("alert")
    expect(healthStatus(base, 2000).status).toBe("warn")
    expect(healthStatus(base, 6000).status).toBe("alert")
    expect(healthStatus({ ...base, diskUsedPercent: 85 }, 150).status).toBe("warn")
    expect(healthStatus(base, null).status).toBe("alert")
  })
})
