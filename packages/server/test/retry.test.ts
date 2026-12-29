import { describe, expect, it } from "vitest";
import { durableBackend } from "../src/auth/auth.js";
import type { PlatformEnv } from "../src/env.js";
import { retryable, retryRead } from "../src/retry.js";

const transient = () => Object.assign(new Error("Network connection lost."), { retryable: true });
const overloaded = () => Object.assign(new Error("Durable Object is overloaded."), { retryable: true, overloaded: true });

describe("reads from Durable Objects", () => {
  it("are tried once more after a transient failure only", async () => {
    expect(retryable(transient())).toBe(true);
    expect(retryable(overloaded())).toBe(false);
    expect(retryable(new Error("x"))).toBe(false);
    let calls = 0;
    expect(await retryRead(async () => (++calls === 1 ? Promise.reject(transient()) : "ok"))).toBe("ok");
    expect(calls).toBe(2);
    calls = 0;
    await expect(retryRead(async () => (++calls, Promise.reject(transient())))).rejects.toThrow("Network connection lost.");
    expect(calls).toBe(2);
    calls = 0;
    await expect(retryRead(async () => (++calls, Promise.reject(overloaded())))).rejects.toThrow("overloaded");
    expect(calls).toBe(1);
  });

  it("of auth state take a fresh stub; writes and useJti are not tried again", async () => {
    const runs: string[] = [];
    let stubs = 0;
    let failNext = 0;
    const AUTH = {
      idFromName: (name: string) => name,
      get: () => {
        const n = ++stubs;
        return {
          run: async (method: string) => {
            runs.push(method + "@" + n);
            if (failNext > 0) {
              failNext--;
              throw transient();
            }
            return "value";
          },
        };
      },
    };
    const backend = durableBackend({ AUTH } as unknown as PlatformEnv);
    failNext = 1;
    expect(await backend.platform().tenantByIssuer("https://host.example")).toBe("value");
    expect(runs).toEqual(["tenantByIssuer@1", "tenantByIssuer@2"]);
    runs.length = 0;
    for (const call of [() => backend.tenant("t1").useJti("j", 1, 0), () => backend.tenant("t1").putPolicy({})]) {
      failNext = 1;
      await expect(call()).rejects.toThrow("Network connection lost.");
    }
    expect(runs.map((r) => r.split("@")[0])).toEqual(["useJti", "putPolicy"]);
  });
});
