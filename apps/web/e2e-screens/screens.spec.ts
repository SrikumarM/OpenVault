import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test, type Page } from "@playwright/test";

/**
 * Not a test of behaviour: walks the signed-in pages with some data in them and saves screenshots for a design review
 * (wide and phone, light and dark). Run with `playwright test -c playwright.screens.config.ts`.
 */
const OWNER = { email: "owner@example.com", password: "owner account password 1", passphrase: "owner vault passphrase 1" };
const OUT = resolve(__dirname, "../test-results/screens");
const field = (page: Page, label: string) => page.getByLabel(new RegExp("^" + label));

test.describe.configure({ mode: "serial" });

test("screens", async ({ browser }) => {
  test.setTimeout(600_000);
  mkdirSync(OUT, { recursive: true });
  execFileSync("node", [resolve(__dirname, "../../api/scripts/clear-rate-limits.cjs")], { cwd: resolve(__dirname, "../../api") });

  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  await page.goto("/setup");
  await field(page, "Organization name").fill("Acme");
  await field(page, "Email").fill(OWNER.email);
  await field(page, "Account password").fill(OWNER.password);
  await field(page, "Confirm account password").fill(OWNER.password);
  await field(page, "Vault passphrase").fill(OWNER.passphrase);
  await field(page, "Confirm vault passphrase").fill(OWNER.passphrase);
  await page.getByRole("button", { name: "Create account" }).click();
  await page.getByLabel("I have stored it somewhere safe").check();
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page).toHaveURL(/\/vault$/);

  // some content
  await page.getByRole("button", { name: "New folder", exact: true }).click();
  await page.getByLabel("New folder name").fill("Servers");
  await page.getByLabel("New folder name").press("Enter");
  await page.getByRole("button", { name: "New folder", exact: true }).click();
  await page.getByLabel("New folder name").fill("Personal accounts");
  await page.getByLabel("New folder name").press("Enter");
  for (const [title, user, url] of [
    ["GitHub", "ops-team", "https://github.com"],
    ["Grafana", "admin", "https://grafana.example.com"],
    ["Postgres prod", "postgres", ""],
    ["Router (home)", "admin", "http://192.168.1.1"],
  ]) {
    await page.getByRole("button", { name: "New login" }).click();
    await field(page, "Title").fill(title!);
    await field(page, "Username").fill(user!);
    await page.getByRole("button", { name: "Generate" }).click();
    if (url) await field(page, "URL").fill(url);
    await page.getByRole("button", { name: "Save" }).click();
    await expect(page.getByText(title!, { exact: true })).toBeVisible();
  }
  await page.getByRole("listitem").filter({ hasText: "Grafana" }).click();

  const shots: [string, string][] = [
    ["/vault", "vault"],
    ["/dashboard", "dashboard"],
    ["/sharing", "shared-with-me"],
    ["/sharing/by-me", "shared-by-me"],
    ["/generator", "generator"],
    ["/settings", "settings"],
    ["/audit", "audit"],
    ["/access/roles", "roles"],
  ];
  for (const [href, name] of shots) {
    if (new URL(page.url()).pathname !== href) await page.getByRole("navigation", { name: "Main" }).locator(`a[href="${href}"]`).click();
    await expect(page).toHaveURL(new RegExp(href + "$"));
    await page.waitForTimeout(1200);
    await page.screenshot({ path: `${OUT}/${name}-wide-light.png` });
    await page.emulateMedia({ colorScheme: "dark" });
    await page.waitForTimeout(600); // let colour transitions finish
    await page.screenshot({ path: `${OUT}/${name}-wide-dark.png` });
    await page.emulateMedia({ colorScheme: "light" });
    await page.waitForTimeout(400);
  }
  // the finder, a dialog and the narrow layout
  await page.getByRole("navigation", { name: "Main" }).locator('a[href="/vault"]').click();
  await expect(page).toHaveURL(/\/vault$/);
  await expect(page.getByRole("heading", { name: "Personal" })).toBeVisible();
  await page.keyboard.press("Control+k");
  await page.getByRole("combobox", { name: "Search items, pages and actions" }).fill("gra");
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${OUT}/palette-wide-light.png` });
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "New login" }).click();
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${OUT}/new-login-wide-light.png` });
  await page.getByRole("button", { name: "Cancel" }).click();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${OUT}/vault-phone-light.png`, fullPage: true });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForTimeout(600);
  await page.screenshot({ path: `${OUT}/vault-phone-dark.png`, fullPage: true });
  await ctx.close();

  const anon = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await anon.goto("/login");
  await anon.waitForTimeout(1500);
  await anon.screenshot({ path: `${OUT}/login-wide-light.png` });
});
