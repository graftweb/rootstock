import { existsSync } from "node:fs";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { createAdminClient, createOperatorClient, generateSigningKey } from "@graftweb/rootstock-host";
import { deploy } from "../src/deploy.js";
import { superviseWorkerd, type SupervisedWorkerd } from "../src/serve.js";
import type { WatchdogEvent } from "../src/watchdog.js";

/*
 * The watchdog with a real workerd: an app's endless loop holds up the process (workerd enforces
 * no CPU limit); the watchdog restarts it and the platform answers again, blames the app, and the
 * circuit breaker takes the app offline once it caused a second restart. Needs the server built
 * (npm run build), as rootstock serve does.
 */

const built = existsSync(fileURLToPath(new URL("../../server/dist/worker.js", import.meta.url)));

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });
}

let run: SupervisedWorkerd | undefined;
let dir: string | undefined;
afterAll(async () => {
  await run?.stop();
  if (dir) await rm(dir, { recursive: true, force: true });
});

describe.skipIf(!built)("watchdog with workerd", () => {
  it("restarts workerd held up by an endless loop, and suspends the app that keeps causing it", async () => {
    const events: WatchdogEvent[] = [];
    dir = await mkdtemp(join(tmpdir(), "rootstock-watchdog-"));
    const port = await freePort();
    const url = "http://127.0.0.1:" + port;
    run = await superviseWorkerd({
      port,
      host: "127.0.0.1",
      dataDir: join(dir, "data"),
      url,
      adminKeys: "t1:key1",
      quiet: true,
      watchdog: { intervalMs: 500, timeoutMs: 1000, failures: 2 },
      log: (e) => events.push(e),
    });
    const { publicJwk } = await generateSigningKey("EdDSA");
    await createOperatorClient({ url, operatorKey: run.operatorKey }).putTenant("t1", { issuer: "https://host.test", jwks: { keys: [publicJwk] } });
    const source = join(dir, "app");
    await mkdir(join(source, "server"), { recursive: true });
    await writeFile(
      join(source, "rootstock.json"),
      JSON.stringify({ rootstock: 1, id: "com.test.spin", version: "1.0.0", compatibilityDate: "2026-12-01", auth: { public: ["/public/"] } }),
    );
    await writeFile(
      join(source, "server/index.js"),
      "export default { async fetch(request) { if (new URL(request.url).pathname === '/public/spin') { for (;;) {} } return new Response('ok'); } };\n",
    );
    await deploy({ url, key: "key1", source });
    const admin = createAdminClient({ url, tenantId: "t1", apiKey: "key1" });
    const requests = await admin.authRequests("com.test.spin");
    await admin.putGrant("com.test.spin", {
      appPermissions: requests.requested.public.map((p) => ({ resource: "public:" + p, access: ["anonymous"] })),
      delegable: [],
      offline: false,
      basedOnManifest: requests.manifestHash,
    });

    const before = await fetch(url + "/");
    expect(before.ok).toBe(true);
    // An app that answers, with a request in flight on the other one, must not be blamed.
    await fetch(url + "/t1/com.test.spin/public/ok").then((r) => r.text());

    const spin = async () => {
      // The loop never ends; the request is dropped when workerd is restarted.
      void fetch(url + "/t1/com.test.spin/public/spin").catch(() => {});
      await new Promise((r) => setTimeout(r, 300));
      const stuck = await fetch(url + "/", { signal: AbortSignal.timeout(500) }).then(() => "answered", () => "stuck");
      expect(stuck).toBe("stuck");
      let back = false;
      for (let i = 0; i < 60 && !back; i++) {
        await new Promise((r) => setTimeout(r, 250));
        back = await fetch(url + "/", { signal: AbortSignal.timeout(300) }).then((r) => r.ok, () => false);
      }
      expect(back).toBe(true);
    };
    const until = async (fn: () => boolean) => {
      for (let i = 0; i < 40 && !fn(); i++) await new Promise((r) => setTimeout(r, 100));
      expect(fn()).toBe(true);
    };

    await spin();
    await until(() => events.some((e) => e.event === "attributed"));
    expect(events.find((e) => e.event === "attributed")).toMatchObject({ tenantId: "t1", appId: "com.test.spin", kind: "request", inflight: 1 });
    // Data survives the restart: the app is still deployed and answers.
    const ok = await fetch(url + "/t1/com.test.spin/public/ok");
    expect(await ok.text()).toBe("ok");
    expect((await admin.suspension("com.test.spin")).strikes).toMatchObject([{ kind: "restart" }]);

    // The second restart it causes takes it offline (2 within an hour by default).
    await spin();
    await until(() => events.some((e) => e.event === "suspended"));
    expect(events.find((e) => e.event === "suspended")).toMatchObject({ tenantId: "t1", appId: "com.test.spin", restarts: 2 });
    const refused = await fetch(url + "/t1/com.test.spin/public/ok");
    expect(refused.status).toBe(503);
    expect(((await refused.json()) as { error: { code: string } }).error.code).toBe("E_APP_SUSPENDED");
    // A loop request now never reaches the app, so the process stays up.
    expect((await fetch(url + "/t1/com.test.spin/public/spin", { signal: AbortSignal.timeout(2000) })).status).toBe(503);

    await admin.resume("com.test.spin");
    expect(await (await fetch(url + "/t1/com.test.spin/public/ok")).text()).toBe("ok");
  }, 90_000);
});
