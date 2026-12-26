import { describe, expect, it } from "vitest";
import { APP_ORIGIN_KEY_LENGTH, appOrigin, appOriginKey, appOriginKeyOf, parseAppOriginTemplate, tenantOriginKey } from "../src/index.js";

describe("app origins", () => {
  it("derives one DNS label per tenant and app, whatever the ids", async () => {
    const key = await appOriginKey("acme", "com.acme.crm");
    expect(key).toMatch(new RegExp(`^[a-z2-7]{${APP_ORIGIN_KEY_LENGTH}}$`));
    expect(key.startsWith(await tenantOriginKey("acme"))).toBe(true);
    expect(await appOriginKey("acme", "com.acme.crm")).toBe(key);
    expect(await appOriginKey("acme", "com.acme.crm--draft-1")).not.toBe(key);
    expect(await appOriginKey("other", "com.acme.crm")).not.toBe(key);
    expect(await appOriginKey("acme", "a".repeat(64) + "." + "b".repeat(63))).toHaveLength(APP_ORIGIN_KEY_LENGTH);
  });

  it("parses templates and refuses the ones that are not one label per app", () => {
    expect(parseAppOriginTemplate("https://{key}.rsapps.example")).toEqual({ template: "https://{key}.rsapps.example", protocol: "https:", domain: ".rsapps.example", port: "" });
    expect(parseAppOriginTemplate("http://{key}.localhost:8787/")).toMatchObject({ protocol: "http:", domain: ".localhost", port: "8787" });
    expect(parseAppOriginTemplate("https://{key}.rsapps.example:443").port).toBe("");
    for (const bad of ["https://rsapps.example", "https://app-{key}.rsapps.example", "https://{key}", "https://{key}.rsapps.example/path", "ftp://{key}.x.example", "https://{key}.{tenant}.x.example", "https://{key}..x.example"]) {
      expect(() => parseAppOriginTemplate(bad), bad).toThrow(TypeError);
    }
  });

  it("builds origins and finds the key in a Host header", async () => {
    const t = parseAppOriginTemplate("http://{key}.localhost:8787");
    const origin = await appOrigin(t, "acme", "com.acme.crm");
    const host = new URL(origin).host;
    expect(origin).toBe(`http://${await appOriginKey("acme", "com.acme.crm")}.localhost:8787`);
    expect(appOriginKeyOf(t, host)).toBe(await appOriginKey("acme", "com.acme.crm"));
    expect(appOriginKeyOf(t, host.toUpperCase())).toBe(await appOriginKey("acme", "com.acme.crm"));
    expect(appOriginKeyOf(t, "localhost:8787")).toBeUndefined();
    expect(appOriginKeyOf(t, host.replace(":8787", ":8788"))).toBeUndefined();
    expect(appOriginKeyOf(t, "www.localhost:8787")).toBeUndefined();
    expect(appOriginKeyOf(t, "x." + host)).toBeUndefined();
    const https = parseAppOriginTemplate("https://{key}.rsapps.example");
    expect(appOriginKeyOf(https, (await appOriginKey("acme", "x.y")) + ".rsapps.example")).toBe(await appOriginKey("acme", "x.y"));
    expect(appOriginKeyOf(https, (await appOriginKey("acme", "x.y")) + ".rsapps.example:8443")).toBeUndefined();
  });
});
