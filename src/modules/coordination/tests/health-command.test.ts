/** @fileoverview `mandem health` shows why a service is not healthy, and still fails. */
import { describe, expect, it } from "vitest";
import { healthAnswer } from "../infrastructure/cli";

describe("mandem health", () => {
  it("returns the answer of a healthy service", async () => {
    const fetchImpl = (async () => Response.json({ ok: true, herdr: "connected" })) as unknown as typeof fetch;
    await expect(healthAnswer("http://127.0.0.1:1", fetchImpl)).resolves.toEqual({ ok: true, herdr: "connected" });
  });

  it("fails on a 503 and carries the reason that the body gives", async () => {
    const fetchImpl = (async () => Response.json({ ok: false, herdr: "disconnected", herdrReason: "no herdr server is running" }, { status: 503 })) as unknown as typeof fetch;
    await expect(healthAnswer("http://127.0.0.1:1", fetchImpl)).rejects.toThrow(/HTTP 503 .*"herdrReason":"no herdr server is running"/u);
  });
});
