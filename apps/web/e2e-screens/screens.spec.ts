import { execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { deflateSync } from "node:zlib";
import { expect, test, type Page } from "@playwright/test";

/**
 * Not a test of behaviour: walks the signed-in pages with some data in them and saves screenshots for a design review
 * (wide and phone, light and dark). Run with `playwright test -c playwright.screens.config.ts`.
 */
const OWNER = { email: "owner@example.com", password: "owner account password 1", passphrase: "owner vault passphrase 1" };
const OUT = resolve(__dirname, "../test-results/screens");
const field = (page: Page, label: string) => page.getByLabel(new RegExp("^" + label));

/** RFC 6238 code for a base32 secret, as an authenticator app would show it. */
function totp(secretBase32: string): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0;
  let value = 0;
  const key: number[] = [];
  for (const ch of secretBase32.replace(/\s+/g, "")) {
    value = (value << 5) | alphabet.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      key.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000)));
  const h = createHmac("sha1", Buffer.from(key)).update(msg).digest();
  const o = h[h.length - 1]! & 15;
  const n = ((h[o]! & 0x7f) << 24) | (h[o + 1]! << 16) | (h[o + 2]! << 8) | h[o + 3]!;
  return String(n % 1_000_000).padStart(6, "0");
}
/** CRC-32 of a PNG chunk (browsers refuse to decode a picture whose chunks do not add up). */
function crc32(buf: Buffer): number {
  let c = ~0;
  for (const b of buf) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
  }
  return ~c >>> 0;
}

/** A 32×32 PNG of a filled disc, to upload as an organization icon. */
function logo(): Buffer {
  const size = 32;
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const rows = Buffer.alloc(size * (1 + size * 4));
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      if ((x - 15.5) ** 2 + (y - 15.5) ** 2 > 14 ** 2) continue;
      rows.set([13, 148, 136, 255], y * (1 + size * 4) + 1 + x * 4);
    }
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}

/** Sidebar navigation; vaults are buttons by name, everything else a link. */
async function open(page: Page, href: string) {
  const nav = page.getByRole("navigation", { name: "Main" });
  if (href === "/vault") {
    await nav.locator('a[href="/vaults"]').click();
    await page.getByRole("table", { name: "Your vaults and the vaults shared with you" }).getByRole("button", { name: /^Open / }).first().click();
  }
  else if (href === "/account") await page.getByRole("link", { name: "Your account" }).first().click();
  else await nav.locator(`a[href="${href}"]`).click();
  await expect(page).toHaveURL(new RegExp(href + "$"));
}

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
  await page.screenshot({ path: `${OUT}/setup-account-wide-light.png` });
  // after the screenshot, so the token is not in it
  await field(page, "Setup token").fill(process.env.SETUP_TOKEN!);
  await page.getByRole("button", { name: "Create account" }).click();

  // two-step verification is set up on the spot: QR code, then the first code, then the backup codes
  await expect(page.getByRole("heading", { name: "Set up two-step verification" })).toBeVisible();
  await page.screenshot({ path: `${OUT}/setup-mfa-wide-light.png` });
  await page.getByRole("button", { name: "Can't scan it? Enter a key instead" }).click();
  const key = (await page.getByLabel("Setup key").innerText()).trim();
  await page.getByLabel("6-digit code").fill(totp(key));
  await page.getByRole("button", { name: "Verify and continue" }).click();
  await expect(page.getByRole("heading", { name: "Save your backup codes" })).toBeVisible();
  await page.screenshot({ path: `${OUT}/setup-backup-codes-wide-light.png` });
  await page.getByLabel("I have saved my backup codes").check();
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByLabel("I have stored it somewhere safe").check();
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page).toHaveURL(/\/vault$/);

  // no vault yet: the first one is created here
  await expect(page.getByRole("heading", { name: "Create your first vault" })).toBeVisible();
  await page.waitForTimeout(800);
  await page.screenshot({ path: `${OUT}/first-vault-wide-light.png` });
  await page.getByRole("button", { name: "Create a vault" }).click();
  await page.getByRole("dialog", { name: "New vault" }).getByLabel(/^Name/).fill("Personal");
  await page.getByRole("dialog", { name: "New vault" }).getByRole("button", { name: "Create vault" }).click();
  await expect(page.getByRole("heading", { name: "Personal", exact: true })).toBeVisible();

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
  // a second vault and a template, so the vault list and the template editor have something in them
  await open(page, "/vaults");
  await page.getByRole("button", { name: "New vault", exact: true }).click();
  await page.getByRole("dialog", { name: "New vault" }).getByLabel(/^Name/).fill("Infrastructure");
  await page.getByRole("dialog", { name: "New vault" }).getByTitle("Plum").click();
  await page.getByRole("dialog", { name: "New vault" }).getByRole("button", { name: "Create vault" }).click();
  await expect(page.getByRole("heading", { name: "Infrastructure", exact: true })).toBeVisible();
  await open(page, "/templates");
  await page.getByRole("button", { name: /^SSH key/ }).click();
  await page.getByRole("button", { name: "Duplicate to my templates" }).click();
  await expect(page.getByText('Copied "SSH key (custom)" to your templates.')).toBeVisible();

  const shots: [string, string][] = [
    ["/vault", "vault"],
    ["/vaults", "vaults"],
    ["/templates", "templates"],
    ["/dashboard", "dashboard"],
    ["/sharing", "shared-with-me"],
    ["/sharing/by-me", "shared-by-me"],
    ["/generator", "generator"],
    ["/settings", "settings"],
    ["/audit", "audit"],
    ["/access/roles", "roles"],
    ["/access/users", "users"],
    ["/account", "account"],
  ];
  for (const [href, name] of shots) {
    if (new URL(page.url()).pathname !== href) await open(page, href);
    await expect(page).toHaveURL(new RegExp(href + "$"));
    await page.waitForTimeout(1200);
    await page.screenshot({ path: `${OUT}/${name}-wide-light.png` });
    await page.emulateMedia({ colorScheme: "dark" });
    await page.waitForTimeout(600); // let colour transitions finish
    await page.screenshot({ path: `${OUT}/${name}-wide-dark.png` });
    await page.emulateMedia({ colorScheme: "light" });
    await page.waitForTimeout(400);
  }
  // your own row on the Users page: the own-scope controls, and the passkey dialog opened from it
  await open(page, "/access/users");
  await page.getByRole("region", { name: "Users" }).getByRole("button", { name: /^Open owner/ }).click();
  await page.waitForTimeout(700);
  await page.screenshot({ path: `${OUT}/users-self-wide-light.png` });
  await page.getByRole("button", { name: "Register a passkey" }).click();
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${OUT}/register-passkey-wide-light.png` });
  await page.getByRole("dialog", { name: "Register a passkey" }).getByRole("button", { name: "Cancel" }).click();
  await page.getByRole("dialog", { name: /^owner/ }).getByRole("button", { name: "Close" }).click();

  // adding a user the cloud-console way: the dialog with its password rules, the sign-in details, then the first sign-in
  await page.getByRole("button", { name: "Add user" }).click();
  const add = page.getByRole("dialog", { name: "Add user" });
  await add.getByLabel(/^Email/).fill("erin@example.com");
  // wait until the dialog knows which ways are turned on
  await expect(add.getByText("Turned off for your organization.").first().or(add.getByRole("checkbox", { name: /User must create a new password/ }))).toBeVisible();
  if (await add.getByRole("button", { name: "Turn on" }).count()) {
    await add.getByRole("button", { name: "Turn on" }).first().click();
    // "are you sure?", with the account password when it is due
    const confirm = page.locator("form[data-app-dialog]").last();
    await expect(confirm).toBeVisible();
    if (await confirm.locator('input[type="password"]').count()) await confirm.locator('input[type="password"]').fill(OWNER.password);
    await confirm.locator('button[type="submit"]').click();
    await expect(add.getByText("Turned off for your organization.")).toHaveCount(0);
  }
  await add.getByRole("radio", { name: "Custom" }).check({ force: true, timeout: 10_000 });
  await add.getByLabel("Password", { exact: true }).fill("Welcome-2026", { timeout: 10_000 });
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${OUT}/add-user-wide-light.png` });
  await add.getByRole("radio", { name: "Autogenerated" }).check({ force: true, timeout: 10_000 });
  await add.getByRole("button", { name: "Next" }).click();
  await add.getByRole("checkbox", { name: /^Auditor/ }).check();
  await add.getByText("Show permissions").first().click();
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${OUT}/add-user-permissions-wide-light.png` });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForTimeout(600);
  await page.screenshot({ path: `${OUT}/add-user-permissions-wide-dark.png` });
  await page.emulateMedia({ colorScheme: "light" });
  await add.getByRole("button", { name: "Next" }).click();
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${OUT}/add-user-review-wide-light.png` });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${OUT}/add-user-review-phone-light.png` });
  await page.setViewportSize({ width: 1440, height: 900 });
  await add.getByRole("button", { name: "Create user" }).click();
  const created = page.getByRole("dialog", { name: "User created" });
  // the account password, only if the app asks (it was confirmed moments ago when turning the method on)
  const popup = page.locator("form[data-app-dialog]").last();
  await expect(popup.or(created).first()).toBeVisible();
  if (await popup.isVisible()) {
    await popup.locator('input[type="password"]').fill(OWNER.password);
    await popup.locator('button[type="submit"]').click();
  }
  await created.getByRole("button", { name: "Show password" }).click();
  const temporary = (await created.getByLabel("Temporary password", { exact: true }).innerText()).trim();
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${OUT}/user-created-wide-light.png` });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForTimeout(600);
  await page.screenshot({ path: `${OUT}/user-created-wide-dark.png` });
  await page.emulateMedia({ colorScheme: "light" });
  await created.getByRole("button", { name: "Done" }).click();
  // her panel: roles, rules of her own and the access check
  await page.getByRole("region", { name: "Users" }).getByRole("button", { name: "Open erin@example.com" }).click();
  const erinPanel = page.getByRole("dialog", { name: "erin@example.com" });
  await erinPanel.getByLabel("Permission to check").selectOption("audit.read");
  await erinPanel.getByRole("button", { name: "Check" }).click();
  await erinPanel.getByRole("region", { name: "Permissions" }).scrollIntoViewIfNeeded();
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${OUT}/user-permissions-wide-light.png` });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForTimeout(600);
  await page.screenshot({ path: `${OUT}/user-permissions-wide-dark.png` });
  await page.emulateMedia({ colorScheme: "light" });
  await erinPanel.getByRole("button", { name: "Close" }).click();

  const erin = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await erin.goto("/login");
  await erin.getByLabel(/^Email/).fill("erin@example.com");
  await erin.getByLabel(/^Account password/).fill(temporary);
  await erin.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(erin.getByRole("heading", { name: "Choose your own password" })).toBeVisible();
  await erin.getByLabel(/^New account password/).fill("erin own pass");
  await erin.waitForTimeout(500);
  await erin.screenshot({ path: `${OUT}/first-sign-in-wide-light.png` });
  await erin.setViewportSize({ width: 390, height: 844 });
  await erin.waitForTimeout(400);
  await erin.screenshot({ path: `${OUT}/first-sign-in-phone-light.png`, fullPage: true });
  await erin.close();

  /** Light and dark; with `phone`, also the narrow layout. */
  async function shoot(name: string, phone = false) {
    await page.waitForTimeout(600);
    await page.screenshot({ path: `${OUT}/${name}-wide-light.png` });
    await page.emulateMedia({ colorScheme: "dark" });
    await page.waitForTimeout(600);
    await page.screenshot({ path: `${OUT}/${name}-wide-dark.png` });
    await page.emulateMedia({ colorScheme: "light" });
    if (phone) {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(500);
      await page.screenshot({ path: `${OUT}/${name}-phone-light.png` });
      await page.setViewportSize({ width: 1440, height: 900 });
    }
    await page.waitForTimeout(300);
  }
  /** OK on the app's own popup when one comes, with the account password if it is asked. */
  async function okIfAsked() {
    const popup = page.locator("form[data-app-dialog]").last();
    await popup.waitFor({ state: "visible", timeout: 4000 }).catch(() => undefined);
    if (!(await popup.isVisible())) return;
    if (await popup.locator('input[type="password"]').count()) await popup.locator('input[type="password"]').fill(OWNER.password);
    await popup.locator('button[type="submit"]').click();
    await expect(popup).toHaveCount(0);
  }

  // the organization's figures, for administrators
  await open(page, "/dashboard");
  await page.getByRole("tab", { name: "Organization" }).click();
  await expect(page.getByRole("heading", { name: "People per role" })).toBeVisible();
  await shoot("dashboard-organization", true);
  await page.getByRole("tab", { name: "Your vaults" }).click();

  // the audit log narrowed to one kind of event
  await open(page, "/audit");
  const filters = page.getByRole("region", { name: "Filters" });
  await filters.getByLabel("What").selectOption({ label: "People" });
  await expect(page).toHaveURL(/category=people/);
  await shoot("audit-filtered", true);
  await filters.getByRole("button", { name: "Clear filters" }).click();

  // the organization's icons, and a vault wearing one
  await open(page, "/settings");
  await page.getByRole("navigation", { name: "Settings sections" }).getByRole("button", { name: "Icons", exact: true }).click();
  await page.getByLabel("Picture for a new icon").setInputFiles({ name: "logo.png", mimeType: "image/png", buffer: logo() });
  const named = page.locator("form[data-app-dialog]").last();
  await named.locator("input").first().fill("Acme logo");
  await named.locator('button[type="submit"]').click();
  await expect(page.getByRole("list", { name: "Organization icons" })).toContainText("Acme logo");
  await shoot("settings-icons", true);
  await open(page, "/vaults");
  for (const [vault, tab, icon] of [
    ["Personal", "Organization", "Acme logo"],
    ["Infrastructure", "Built in", "Server"],
  ] as const) {
    await page.getByRole("button", { name: `Actions for ${vault}` }).click();
    await page.getByRole("menuitem", { name: "Edit name, colour and icon" }).click();
    const details = page.getByRole("dialog", { name: "Vault details" });
    await details.getByRole("button", { name: "Choose an icon" }).click();
    const picker = page.getByRole("dialog", { name: "Choose an icon" });
    await picker.getByRole("tab", { name: tab }).click();
    if (vault === "Personal") await shoot("icon-picker");
    await picker.getByRole("button", { name: icon, exact: true }).click();
    await details.getByRole("button", { name: "Save" }).click();
    await expect(details).toHaveCount(0);
  }
  await shoot("vaults-icons");

  // the recycle bin, and "Restore to…" for a key whose folder was deleted after it
  await open(page, "/vault");
  await page.getByRole("button", { name: "New folder", exact: true }).click();
  await page.getByLabel("New folder name").fill("Old project");
  await page.getByLabel("New folder name").press("Enter");
  await page.getByRole("button", { name: "Old project", exact: true }).click();
  await page.getByRole("button", { name: "New login" }).click();
  await field(page, "Title").fill("Project key");
  await page.getByRole("button", { name: "Generate" }).click();
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText("Project key").first()).toBeVisible();
  await page.getByRole("button", { name: "More actions for Project key", exact: true }).click();
  await page.getByRole("menuitem", { name: "Move to recycle bin" }).click();
  await okIfAsked();
  await page.getByRole("button", { name: "Old project", exact: true }).hover();
  await page.getByRole("button", { name: "Actions for folder Old project" }).click();
  await page.getByRole("menuitem", { name: "Move to recycle bin" }).click();
  await okIfAsked();
  await expect(page.getByRole("button", { name: "Old project", exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: /^Recycle bin/ }).click();
  await shoot("bin", true);
  await page.getByRole("listitem").filter({ hasText: "Project key" }).getByRole("button", { name: "Restore" }).click();
  const restoreTo = page.getByRole("dialog", { name: "Restore to…" });
  await expect(restoreTo).toBeVisible();
  await shoot("restore-to", true);
  await restoreTo.getByRole("button", { name: "Restore" }).click();
  await expect(page.getByText('Restored "Project key" to Old project.')).toBeVisible();

  // sharing from "Shared by me": a new share, and the rules tab with a rule being written
  await open(page, "/sharing/by-me");
  await page.getByRole("button", { name: "New share" }).click();
  await shoot("new-share-menu");
  await page.getByRole("menuitem", { name: /^Share a vault, folder or item/ }).click();
  const newShare = page.getByRole("dialog", { name: "New share" });
  await newShare.getByText("An item", { exact: true }).click();
  await shoot("new-share");
  await page.keyboard.press("Escape");
  await expect(newShare).toHaveCount(0);
  await page.getByRole("button", { name: "New share" }).click();
  await page.getByRole("menuitem", { name: /^Share by rule/ }).click();
  const rule = page.getByRole("dialog", { name: "New sharing rule" });
  await rule.getByLabel("Name").fill("Admin logins for on-call");
  await rule.getByLabel("Field of condition 1").selectOption("username");
  await rule.getByLabel("Comparison of condition 1").selectOption("is");
  await rule.getByLabel("Value of condition 1").fill("admin");
  await expect(rule.getByText(/items? match(es)? now\./)).toBeVisible();
  await shoot("rule-editor", true);
  await page.keyboard.press("Escape");

  // Settings as a list of sections, each with its own panel; and a search across them
  await open(page, "/settings");
  const sections = page.getByRole("navigation", { name: "Settings sections" });
  for (const [name, file] of [
    ["Preferences", "settings-preferences"],
    ["Organization", "settings-organization"],
    ["Branding and display", "settings-branding"],
    ["Security", "settings-security"],
    ["Data retention", "settings-retention"],
  ] as const) {
    await sections.getByRole("button", { name, exact: true }).click();
    await shoot(file, name === "Organization" || name === "Security");
  }
  await page.getByPlaceholder("Search settings").fill("password");
  await shoot("settings-search");
  await page.getByPlaceholder("Search settings").fill("");

  // the menu opened out (it starts icon-only), and who is online
  await page.getByRole("button", { name: "Expand menu" }).click();
  await shoot("sidebar-expanded");
  await page.getByRole("button", { name: "Collapse menu" }).click();
  await open(page, "/access/users");
  await page.getByRole("navigation", { name: "Show" }).getByRole("button", { name: /^Online/ }).click();
  await shoot("users-online", true);

  // the organization's look: compact, dark, another font (then back)
  // your own look, in Preferences: compact and another font (then back)
  await open(page, "/settings");
  await sections.getByRole("button", { name: "Preferences", exact: true }).click();
  await page.getByLabel("Density").selectOption("compact");
  await page.getByRole("button", { name: "Interface font", exact: true }).click();
  await shoot("settings-fonts");
  await page.getByRole("option", { name: /^Inter/ }).click();
  await open(page, "/vault");
  await shoot("vault-compact-inter");
  await open(page, "/settings");
  await sections.getByRole("button", { name: "Preferences", exact: true }).click();
  await page.getByLabel("Density").selectOption("comfortable");
  await page.getByRole("button", { name: "Interface font", exact: true }).click();
  await page.getByRole("option", { name: /^Atkinson Hyperlegible/ }).click();
  await expect(page.locator("html")).not.toHaveAttribute("data-density", "compact");

  // template fields: hidden and the generator are separate choices; templates out to a file and back
  await open(page, "/templates");
  await page.getByRole("button", { name: "New template in My templates" }).click();
  await page.getByLabel("Template name").fill("API token");
  await page.getByLabel("Label of field 1").fill("Token");
  await page.getByRole("checkbox", { name: "Hidden by default (field 1)" }).check();
  await page.getByRole("checkbox", { name: "Password generator (field 1)" }).check();
  await shoot("template-field-options");
  await page.getByRole("tab", { name: "Preview" }).click();
  await shoot("template-preview");
  await page.getByRole("tab", { name: "Fields" }).click();
  await page.getByRole("button", { name: "Create template" }).click();
  await expect(page.getByText('Saved "API token".')).toBeVisible();
  await page.getByRole("button", { name: "Export", exact: true }).click();
  await shoot("template-export");
  const download = page.waitForEvent("download");
  await page.getByRole("dialog", { name: "Export templates" }).getByRole("button", { name: "Download file" }).click();
  const body = await (await import("node:fs")).promises.readFile((await (await download).path())!, "utf8");
  await page.getByRole("button", { name: "Import", exact: true }).click();
  const imp = page.getByRole("dialog", { name: "Import templates" });
  await imp.locator('input[type="file"]').setInputFiles({ name: "my-templates.json", mimeType: "application/json", buffer: Buffer.from(body) });
  await expect(imp.getByRole("list", { name: "Templates in the file" })).toContainText('as "API token (2)"');
  await shoot("template-import", true);
  await page.keyboard.press("Escape");

  await open(page, "/account");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(600);
  await page.screenshot({ path: `${OUT}/account-phone-light.png`, fullPage: true });
  await page.setViewportSize({ width: 1440, height: 900 });

  // the finder, a dialog and the narrow layout
  await open(page, "/vault");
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
