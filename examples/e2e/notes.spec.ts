import { expect, test, type FrameLocator, type Page } from "@playwright/test";

/** The host page with the notes app mounted, signed in as user. */
async function open(page: Page, user: string): Promise<FrameLocator> {
  await page.goto("/host/");
  await expect(page.locator("#status")).toHaveText(/^ready: /);
  if (user !== (await page.locator("#user").inputValue())) await switchUser(page, user);
  return notes(page);
}

function notes(page: Page): FrameLocator {
  return page.frameLocator("#app iframe");
}

/** Sign in as another user: the host starts the app again, and says so once the new instance is ready. */
async function switchUser(page: Page, user: string): Promise<void> {
  await page.locator("#user").fill(user);
  await page.locator("#user").dispatchEvent("change");
  await expect(page.locator("#status")).toHaveText("ready: " + user);
}

async function add(app: FrameLocator, text: string): Promise<void> {
  await app.locator("#text").fill(text);
  await expect(app.locator("#text")).toHaveValue(text);
  await app.locator("#add button").click();
  await expect(app.locator("#list li", { hasText: text })).toHaveCount(1);
}

test("an app adds, lists and deletes notes through the host proxy", async ({ page }) => {
  const app = await open(page, "alice");
  const text = "note " + Date.now();
  await add(app, text);
  await expect(app.locator("#error")).toHaveText("");

  // A fresh instance reads them back from the backend.
  await page.reload();
  await expect(page.locator("#status")).toHaveText("ready: alice");
  await expect(notes(page).locator("#list li", { hasText: text })).toHaveCount(1);

  await notes(page).locator("#list li", { hasText: text }).getByRole("button", { name: "Delete" }).click();
  await expect(notes(page).locator("#list li", { hasText: text })).toHaveCount(0);
  await expect(notes(page).locator("#error")).toHaveText("");
});

test("each user sees only their own notes", async ({ page }) => {
  const app = await open(page, "alice");
  const text = "alice only " + Date.now();
  await add(app, text);

  await switchUser(page, "bob");
  const bob = notes(page);
  await expect(bob.locator("#text")).toBeVisible();
  await expect(bob.locator("#error")).toHaveText("");
  await expect(bob.locator("#list li", { hasText: text })).toHaveCount(0);
  await add(bob, "bob's " + Date.now());

  await switchUser(page, "alice");
  await expect(notes(page).locator("#list li", { hasText: text })).toHaveCount(1);
  await expect(notes(page).locator("#list li", { hasText: "bob's" })).toHaveCount(0);
});

test("an export streams: each line arrives as the backend writes it", async ({ page }, info) => {
  const app = await open(page, "streamer-" + info.project.name);
  for (let i = 1; i <= 4; i++) await add(app, "streamed " + i);
  const pace = 400;
  await app.locator("#pace").fill(String(pace));
  await app.locator("#export").click();
  await expect(app.locator("#transfer")).toHaveText(/^exported 4 notes in \d+ chunks$/, { timeout: 15_000 });
  await expect(app.locator("#exported")).toContainText("streamed 4");
  // Buffered somewhere on the way (gateway, host proxy, Graft), the chunks would all arrive at once.
  const at = JSON.parse((await app.locator("#transfer").getAttribute("data-chunks")) ?? "[]") as number[];
  expect(at.length).toBeGreaterThanOrEqual(4);
  expect(at[at.length - 1]! - at[0]!).toBeGreaterThan(3 * pace * 0.75);
});

test("a large request body streams from the app to the backend", async ({ page }, info) => {
  const app = await open(page, "importer-" + info.project.name);
  const line = (i: number) => JSON.stringify({ text: "imported " + i + " " + "x".repeat(9_000) }) + "\n";
  const count = 600;
  const body = Buffer.from(Array.from({ length: count }, (_, i) => line(i + 1)).join(""));
  expect(body.byteLength).toBeGreaterThan(5 << 20);
  await app.locator("#import").setInputFiles({ name: "notes.ndjson", mimeType: "application/x-ndjson", buffer: body });
  await expect(app.locator("#transfer")).toHaveText("imported " + count + " notes, " + body.byteLength + " bytes", { timeout: 30_000 });
  await expect(app.locator("#error")).toHaveText("");
  await expect(app.locator("#list li")).toHaveCount(100);
  await expect(app.locator("#list li", { hasText: "imported " + count + " " })).toHaveCount(1);
});
