import { convexTest } from "convex-test"
import { describe, expect, it } from "vitest"
import schema from "../../convex/schema"
import { healthStatus } from "../../convex/health"

const makeT = () => convexTest(schema, import.meta.glob("../../convex/**/*.*s"))

describe("health check", () => {
  it("answers server numbers only, with a status, and reuses one answer for 30 seconds", async () => {
    const t = makeT()
    const res = await t.fetch("/health")
    expect(res.status).toBe(200)
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*")
    const body = await res.json()
    expect(["ok", "warn", "alert"]).toContain(body.status)
    expect(body.cores).toBeGreaterThan(0)
    expect(typeof body.sampleQueryMs).toBe("number")
    expect(Object.keys(body).sort()).toEqual(
      ["at", "cachedSeconds", "cores", "cpuPercent", "diskTotalGb", "diskUsedPercent", "levels", "load1", "load15", "load5", "memTotalGb", "memUsedPercent", "reasons", "sampleQueryMs", "status", "tookMs", "uptimeHours"].sort(),
    )
    const again = await (await t.fetch("/health")).json()
    expect(again.at).toBe(body.at)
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
