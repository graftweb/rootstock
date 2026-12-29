import { describe, expect, it } from "vitest";
import type { AuthRequests } from "@graftweb/rootstock-protocol";
import { describeInstall } from "../src/host.js";

const graft = {
  id: "com.example.notes",
  version: "0.2.0",
  name: "Notes",
  uses: { methods: ["rootstock.fetch"] },
  permissions: { browser: ["clipboard-write"], popups: true },
  storage: { shared: [{ name: "com.example.photos", access: "r" as const }] },
  csp: { "connect-src": ["https://api.example.com"] },
  backend: { required: true },
};

function requests(over: Partial<AuthRequests> = {}): AuthRequests {
  const none = { app: [], delegate: [], offline: false, egress: [], public: [] };
  return {
    appId: "com.example.notes",
    version: "0.2.0",
    manifestHash: "h",
    requested: {
      app: [{ resource: "infra:kv:com.example.cache", access: ["r"] }, { resource: "infra:sql:com.example.orders/DB", access: ["r"] }],
      delegate: [{ resource: "app:com.example.notes", access: ["notes.read", "notes.write"] }, { resource: "app:com.example.contacts", access: ["contacts.read"] }],
      offline: true,
      egress: ["https://api.example.com"],
      public: ["/hooks/"],
    },
    missing: { ...none, delegate: [{ resource: "app:com.example.contacts", access: ["contacts.read"] }], egress: ["https://api.example.com"] },
    ...over,
  };
}

describe("describeInstall", () => {
  it("lists the front end's and the backend's requests together, marking what is not granted", () => {
    const d = describeInstall({
      graft,
      rootstock: requests(),
      graftGrant: { browser: ["clipboard-write"], popups: false, shared: [{ name: "com.example.photos", access: "rw" }], csp: {} },
      backends: [{ appId: "com.example.contacts", version: "1.0.0", scopes: { "contacts.read": { description: "Read your contacts" } } }],
    });
    expect(d).toMatchObject({ appId: "com.example.notes", version: "0.2.0", name: "Notes", warnings: [], needsDecision: true });
    const by = (label: string) => d.items.find((i) => i.label === label);
    expect(by("Call rootstock.fetch")).toEqual({ source: "graft", kind: "uses", label: "Call rootstock.fetch" });
    expect(by("Browser permission: clipboard-write")?.granted).toBe(true);
    expect(by("Open pop-ups")?.granted).toBe(false);
    expect(by("Shared files com.example.photos: read")?.granted).toBe(true);
    expect(by("Content Security Policy connect-src https://api.example.com")?.granted).toBe(false);
    expect(by("Shared kv com.example.cache: read")).toMatchObject({ source: "rootstock", kind: "app", granted: true });
    expect(by("Read the SQL database DB of com.example.orders")).toMatchObject({ source: "rootstock", kind: "app", granted: true });
    expect(by("Act for the user on its own backend: notes.read, notes.write")?.granted).toBe(true);
    expect(by("Act for the user on the backend of com.example.contacts: contacts.read")).toMatchObject({ granted: false, detail: "contacts.read: Read your contacts" });
    expect(by("Act for the user while the user is away (offline consents)")?.granted).toBe(true);
    expect(by("Fetch https://api.example.com from the backend")).toMatchObject({ kind: "egress", granted: false });
    expect(by("Serve /hooks/ without credentials")?.granted).toBe(true);
    expect(d.markdown).toContain("### Front end (Graft)");
    expect(d.markdown).toContain("### Backend (Rootstock)");
    expect(d.markdown).toContain("- Act for the user on the backend of com.example.contacts: contacts.read (contacts.read: Read your contacts) **(not granted yet)**");
  });

  it("leaves Graft items unmarked without a grant to compare with, and needs no decision once all is granted", () => {
    const none = { app: [], delegate: [], offline: false, egress: [], public: [] };
    const d = describeInstall({ graft: { id: "a.b", version: "1.0.0", uses: { methods: ["rootstock.*"] }, permissions: { downloads: true } }, rootstock: requests({ appId: "a.b", version: "1.0.0", missing: none }) });
    expect(d.items.filter((i) => i.source === "graft").every((i) => i.granted === undefined)).toBe(true);
    expect(d.needsDecision).toBe(false);
    expect(d.name).toBe("a.b");
  });

  it("reads backend from a resolved manifest's extra", () => {
    const d = describeInstall({ graft: { id: "a.b", version: "1.0.0", extra: { backend: { required: true } } } });
    expect(d.warnings).toEqual(["The app needs a backend (backend.required), and it has none."]);
    expect(d.markdown).not.toContain("Backend (Rootstock)");
  });

  it("warns when the front end and the backend do not fit together", () => {
    expect(describeInstall({ graft: { id: "a.b", version: "1.0.0", uses: { methods: ["rootstock.fetch"] } } }).warnings).toEqual(["The app calls rootstock.fetch, and it has no backend."]);
    expect(describeInstall({ graft: { id: "a.b", version: "1.0.0" }, rootstock: requests() }).warnings).toEqual([
      "The backend is com.example.notes, not a.b: a front end and its backend share one app id.",
      "The app has a backend, but its graft.json does not list rootstock.fetch in uses.methods.",
    ]);
    expect(describeInstall({ graft: { ...graft, version: "0.1.0" }, rootstock: requests() }).warnings).toEqual(["The front end is version 0.1.0 and the backend 0.2.0."]);
    expect(describeInstall({ graft: { ...graft, uses: { methods: ["rootstock.fetch", "rootstock.token"] } }, rootstock: requests() }).warnings[0]).toMatch(/rootstock.token.*connect-src/);
  });
});
