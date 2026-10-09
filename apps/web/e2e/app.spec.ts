import { execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { resolve } from "node:path";
import { expect, test, type Browser, type Page } from "@playwright/test";

const OWNER = { email: "owner@example.com", password: "owner master password 1" };
const BOB = { email: "bob@example.com", password: "bob master password 123" };

function clearRateLimits() {
  execFileSync("node", [resolve(__dirname, "../../api/scripts/clear-rate-limits.cjs")], { cwd: resolve(__dirname, "../../api") });
}

// Hints are part of the accessible name, so match the label as a whole leading phrase.
const field = (page: Page, label: string) => page.getByLabel(new RegExp("^" + label));

async function expectVault(page: Page) {
  await expect(page).toHaveURL(/\/vault$/);
}

async function signIn(page: Page, who: { email: string; password: string }, code?: string) {
  clearRateLimits();
  await page.goto("/login");
  await field(page, "Email").fill(who.email);
  await field(page, "Master password").fill(who.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  if (code) {
    await field(page, "Verification code").fill(code);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
  }
  await expectVault(page);
}

// A full page load drops the in-memory keys, so move around the app with its own links.
async function go(page: Page, href: string) {
  if (new URL(page.url()).pathname === href) return;
  await page.getByRole("navigation", { name: "Main" }).locator(`a[href="${href}"]`).click();
  await expect(page).toHaveURL(new RegExp(href + "$"));
}

async function signOut(page: Page) {
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page).toHaveURL(/\/login$/);
}

function base32Decode(s: string): Buffer {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of s.replace(/=+$/, "")) {
    value = (value << 5) | alphabet.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

function totp(secretBase32: string, stepOffset = 0): string {
  const counter = Math.floor(Date.now() / 30000) + stepOffset;
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = createHmac("sha1", base32Decode(secretBase32)).update(msg).digest();
  const o = h[h.length - 1]! & 15;
  const n = ((h[o]! & 0x7f) << 24) | (h[o + 1]! << 16) | (h[o + 2]! << 8) | h[o + 3]!;
  return String(n % 1_000_000).padStart(6, "0");
}

async function newPage(browser: Browser) {
  const ctx = await browser.newContext();
  return ctx.newPage();
}

test.describe.configure({ mode: "serial" });

let recoveryKey = "";
let inviteUrl = "";

test("first-run setup creates the owner and shows the Recovery Key once", async ({ page }) => {
  await page.goto("/");
  await expect(page).toHaveURL(/\/setup$/);
  await field(page, "Organization name").fill("Acme");
  await field(page, "Email").fill(OWNER.email);
  await field(page, "Master password").fill(OWNER.password);
  await field(page, "Confirm master password").fill(OWNER.password);
  await page.getByRole("button", { name: "Create account" }).click();

  await expect(page.getByText("Save your Recovery Key")).toBeVisible();
  recoveryKey = (await page.locator("code").first().innerText()).trim();
  expect(recoveryKey.length).toBeGreaterThan(30);
  await expect(page.getByRole("button", { name: "Continue" })).toBeDisabled();
  await page.getByLabel("I have stored it somewhere safe").check();
  await page.getByRole("button", { name: "Continue" }).click();
  await expectVault(page);
  await expect(page.getByRole("heading", { name: "Personal" })).toBeVisible();

  // setup cannot be run a second time
  await page.goto("/setup");
  await field(page, "Organization name").fill("Evil");
  await field(page, "Email").fill("evil@example.com");
  await field(page, "Master password").fill("another long password 1");
  await field(page, "Confirm master password").fill("another long password 1");
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page.getByRole("alert")).toBeVisible();
});

test("create, lock, unlock, edit, search and delete a login", async ({ page }) => {
  await signIn(page, OWNER);
  await page.getByRole("button", { name: "New login" }).click();
  await field(page, "Title").fill("Router");
  await field(page, "Username").fill("admin");
  await page.getByRole("button", { name: "Generate" }).click();
  const generated = await field(page, "Password").inputValue();
  expect(generated).toHaveLength(20);
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText("Router")).toBeVisible();

  // reload drops the keys: the vault is locked until the master password is entered again
  await page.reload();
  await expect(page).toHaveURL(/\/login$/);
  await expect(page.getByText("Vault locked")).toBeVisible();
  await field(page, "Master password").fill("wrong password");
  await page.getByRole("button", { name: "Unlock", exact: true }).click();
  await expect(page.getByRole("alert")).toBeVisible();
  await field(page, "Master password").fill(OWNER.password);
  await page.getByRole("button", { name: "Unlock", exact: true }).click();
  await expectVault(page);
  await expect(page.getByText("Router")).toBeVisible();

  await page.getByRole("button", { name: "Show" }).click();
  await expect(page.getByText(generated)).toBeVisible();

  // writes still work after a reload (the CSRF token is recovered)
  await page.getByRole("button", { name: "Edit" }).click();
  await field(page, "Title").fill("Router (home)");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText("Router (home)")).toBeVisible();

  await page.getByLabel("Search").fill("zzz");
  await expect(page.getByText("No items yet.")).toBeVisible();
  await page.getByLabel("Search").fill("home");
  await expect(page.getByText("Router (home)")).toBeVisible();

  page.once("dialog", (d) => d.accept());
  await page.getByRole("button", { name: "Delete" }).click();
  await expect(page.getByText("Router (home)")).toHaveCount(0);
});

test("history keeps earlier versions and the recycle bin brings a deleted login back", async ({ page }) => {
  await signIn(page, OWNER);

  // the login deleted in the previous test is in the recycle bin, not gone
  await page.getByRole("tab", { name: "Recycle bin" }).click();
  await expect(page.getByText("Router (home)")).toBeVisible();
  await page.getByRole("button", { name: "Restore" }).click();
  await expect(page.getByText(/Restored "Router \(home\)"/)).toBeVisible();
  await page.getByRole("tab", { name: "Logins" }).click();
  await expect(page.getByText("Router (home)")).toBeVisible();

  // two more edits, then look at the history
  await page.getByRole("button", { name: "Edit" }).click();
  await field(page, "Password").fill("second-password-AAA");
  await page.getByRole("button", { name: "Save" }).click();
  await page.getByRole("button", { name: "Edit" }).click();
  await field(page, "Password").fill("third-password-BBB");
  await field(page, "Title").fill("Router (office)");
  await page.getByRole("button", { name: "Save" }).click();
  await page.getByRole("button", { name: "Edit" }).click();
  const history = page.locator("section").filter({ has: page.getByRole("heading", { name: "History" }) });
  await expect(history.getByRole("button", { name: "Restore this version" })).toHaveCount(3);

  // the oldest version is the original login: restoring it brings back the first title
  await history.getByRole("button", { name: "Restore this version" }).last().click();
  await expect(field(page, "Title")).toHaveValue("Router");
  await expect(history.getByRole("button", { name: "Restore this version" })).toHaveCount(4);

  // deleting and erasing for good
  await page.getByRole("button", { name: "Cancel" }).click();
  page.once("dialog", (d) => d.accept());
  await page.getByRole("button", { name: "Delete" }).click();
  await page.getByRole("tab", { name: "Recycle bin" }).click();
  page.once("dialog", (d) => d.accept());
  await page.getByRole("button", { name: "Delete permanently" }).click();
  await expect(page.getByText("The recycle bin is empty", { exact: true })).toBeVisible();
  await page.getByRole("tab", { name: "Logins" }).click();
});

test("a template gives a folder its own fields, locks once items use it, and folders go to the bin as a batch", async ({ page }) => {
  await signIn(page, OWNER);

  // design a template from a blank start
  await page.getByRole("tab", { name: "Templates" }).click();
  await page.getByRole("button", { name: "New template" }).click();
  await page.getByRole("button", { name: "Blank template" }).click();
  await page.getByLabel("Template name").fill("Server login");
  await page.getByLabel("Label of field 1").fill("Host");
  await page.getByRole("button", { name: "Add field" }).click();
  await page.getByLabel("Label of field 2").fill("Root password");
  await page.getByLabel("Type of field 2").selectOption("password");
  await page.getByRole("button", { name: "Add field" }).click();
  await page.getByLabel("Label of field 3").fill("Environment");
  await page.getByLabel("Type of field 3").selectOption("select");
  await page.getByLabel("Choices of field 3").fill("prod\nstaging");
  await page.getByRole("button", { name: "Save template" }).click();
  await expect(page.getByText('Saved the template "Server login".')).toBeVisible();
  await expect(page.getByText("unused", { exact: true })).toBeVisible();

  // a folder that uses it
  await page.getByRole("tab", { name: "Logins" }).click();
  await page.getByRole("button", { name: "New folder", exact: true }).click();
  await page.getByLabel("New folder name").fill("Servers");
  await page.getByLabel("New folder name").press("Enter");
  await page.getByRole("button", { name: "Servers", exact: true }).click();
  await page.getByLabel("Template of folder Servers").selectOption({ label: "Server login" });
  await expect(page.getByTitle("Template: Server login")).toBeVisible(); // the assignment has been saved and reloaded

  // new items there show the template's fields instead of the classic login form
  await page.getByRole("button", { name: "New login" }).click();
  await expect(page.getByRole("heading", { name: "New Server login" })).toBeVisible();
  await expect(page.getByLabel("Username")).toHaveCount(0);
  await field(page, "Title").fill("Prod DB");
  await field(page, "Host").fill("db1.internal");
  await page.getByRole("button", { name: "Generator options for Root password" }).click();
  await page.getByRole("tab", { name: "passphrase" }).click();
  await expect(field(page, "Root password")).toHaveValue(/^[a-z]+(-[a-z]+)+$/);
  await page.getByLabel("Environment").selectOption("staging");
  await page.getByLabel("Tags").fill("db");
  await page.getByLabel("Tags").press("Enter");
  await page.getByLabel("Expires on").fill("2020-01-01");
  await page.getByRole("button", { name: "Favorite", exact: true }).click();
  await page.getByRole("button", { name: "Save" }).click();

  const row = page.getByRole("listitem").filter({ hasText: "Prod DB" });
  await expect(row.getByText("db1.internal")).toBeVisible();
  await expect(row.getByText("Server login", { exact: true })).toBeVisible();
  await expect(row.getByText("Expired")).toBeVisible();
  await expect(row.getByText("db", { exact: true })).toBeVisible();
  await expect(row.getByRole("button", { name: /Remove Prod DB from favorites/ })).toBeVisible();

  // the template and the folder's choice are now frozen
  await page.getByLabel("Template of folder Servers").selectOption({ label: "No template (classic login)" });
  await expect(page.getByRole("navigation", { name: "Browse items" }).getByRole("alert")).toContainText("can only be changed while");
  await page.getByRole("tab", { name: "Templates" }).click();
  await expect(page.getByText("used by 1 item")).toBeVisible();
  await page.getByRole("button", { name: "View" }).click();
  await expect(page.getByText(/can no longer be changed/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Save template" })).toHaveCount(0);
  await page.getByRole("button", { name: "Back" }).click();
  await expect(page.getByRole("button", { name: "Delete" })).toBeDisabled();
  await page.getByRole("tab", { name: "Logins" }).click();

  // duplicate keeps the template
  await row.getByRole("button", { name: "Duplicate" }).click();
  await expect(page.getByText("Prod DB (copy)")).toBeVisible();

  // deleting the folder takes everything in it to the bin together
  await page.getByRole("button", { name: "Servers", exact: true }).hover();
  page.once("dialog", (d) => d.accept());
  await page.getByRole("button", { name: "Delete folder Servers" }).click();
  await expect(page.getByRole("button", { name: "Servers", exact: true })).toHaveCount(0); // the delete has finished
  await page.getByRole("tab", { name: "Recycle bin" }).click();
  await expect(page.getByText("Prod DB (copy)")).toBeVisible();
  await expect(page.getByText("with folder Servers")).toHaveCount(2);
  await page.getByRole("listitem").filter({ hasText: "Folder ·" }).getByRole("button", { name: "Restore" }).click();
  await expect(page.getByText(/Restored the folder "Servers"/)).toBeVisible();
  await expect(page.getByText("The recycle bin is empty", { exact: true })).toBeVisible();

  // clean up: erase everything, after which the template is free to delete
  await page.getByRole("tab", { name: "Logins" }).click();
  await page.getByRole("button", { name: "Servers", exact: true }).hover();
  page.once("dialog", (d) => d.accept());
  await page.getByRole("button", { name: "Delete folder Servers" }).click();
  await expect(page.getByRole("button", { name: "Servers", exact: true })).toHaveCount(0); // the delete has finished
  await page.getByRole("tab", { name: "Recycle bin" }).click();
  page.once("dialog", (d) => d.accept());
  await page.getByRole("button", { name: "Empty bin" }).click();
  await expect(page.getByText("The recycle bin is empty", { exact: true })).toBeVisible();
  await page.getByRole("tab", { name: "Templates" }).click();
  await expect(page.getByText("unused", { exact: true })).toBeVisible();
  page.once("dialog", (d) => d.accept());
  await page.getByRole("button", { name: "Delete" }).click();
  await expect(page.getByText('Deleted "Server login".')).toBeVisible();
  await page.getByRole("tab", { name: "Logins" }).click();
});

test("the vault locks itself after a quiet period, with a warning first", async ({ page }) => {
  await signIn(page, OWNER);

  // the setting lives on this device
  await go(page, "/settings");
  const auto = page.locator("section").filter({ has: page.getByRole("heading", { name: "Auto-lock" }) });
  await auto.getByLabel("Lock the vault after").selectOption("15");
  expect(await page.evaluate(() => JSON.parse(window.localStorage.getItem("pm.autolock") ?? "{}").minutes)).toBe(15);

  // a very short period (12 s), written the way the settings page stores it; a reload locks, so unlock again
  await page.evaluate(() => window.localStorage.setItem("pm.autolock", JSON.stringify({ minutes: 0.2, lockWhenHidden: false, hiddenMinutes: 1 })));
  await page.reload();
  await expect(page.getByText("Vault locked")).toBeVisible();
  await field(page, "Master password").fill(OWNER.password);
  await page.getByRole("button", { name: "Unlock", exact: true }).click();
  await expectVault(page);

  // close to the limit a warning appears, and "Stay unlocked" restarts the clock
  await expect(page.getByRole("alertdialog", { name: "Auto-lock warning" })).toBeVisible();
  await page.getByRole("button", { name: "Stay unlocked" }).click();
  await expect(page.getByRole("alertdialog", { name: "Auto-lock warning" })).toHaveCount(0);

  // left alone, it locks and asks for the master password again
  await expect(page.getByText("Vault locked")).toBeVisible({ timeout: 40_000 });
  await expect(page).toHaveURL(/\/login$/);
});

test("you can see where you are signed in, end other sessions, and an organization can cap the auto-lock", async ({ page, browser }) => {
  await signIn(page, OWNER);
  await go(page, "/settings");
  const card = page.locator("section").filter({ has: page.getByRole("heading", { name: "Devices and sessions" }) });

  // earlier tests left sessions open: start from a clean slate by ending them all
  await card.getByLabel(/^Confirm with master password to end other sessions/).fill(OWNER.password);
  await card.getByRole("button", { name: "End all other sessions" }).click();
  await expect(card.getByText(/^Ended \d+ other sessions?\.$/)).toBeVisible();
  await expect(card.getByRole("listitem")).toHaveCount(1);

  const second = await newPage(browser);
  await signIn(second, OWNER);
  await go(page, "/vault");
  await go(page, "/settings");
  await expect(card.getByRole("listitem")).toHaveCount(2);
  await expect(card.getByText("this device")).toBeVisible();

  await card.getByRole("button", { name: "End session" }).click();
  await expect(card.getByText(/Ended the session on/)).toBeVisible();
  await expect(card.getByRole("listitem")).toHaveCount(1);
  await second.reload(); // the other browser finds out the next time it talks to the server
  await expect(second).toHaveURL(/\/login$/);
  await expect(second.getByRole("button", { name: "Sign in", exact: true })).toBeVisible();

  // ending all the others asks for the master password
  const third = await newPage(browser);
  await signIn(third, OWNER);
  await go(page, "/vault");
  await go(page, "/settings");
  await card.getByLabel(/^Confirm with master password to end other sessions/).fill(OWNER.password);
  await card.getByRole("button", { name: "End all other sessions" }).click();
  await expect(card.getByText("Ended 1 other session.")).toBeVisible();
  await third.reload();
  await expect(third).toHaveURL(/\/login$/);

  // an organization limit narrows what people can choose, and can be lifted again
  const auto = page.locator("section").filter({ has: page.getByRole("heading", { name: "Auto-lock" }) });
  await expect(auto.getByRole("option", { name: "Never without activity" })).toHaveCount(1);
  await auto.getByLabel("Longest auto-lock anyone may choose").selectOption("5");
  await auto.getByLabel(/^Confirm with master password \(auto-lock limit\)/).fill(OWNER.password);
  await auto.getByRole("button", { name: "Save limit" }).click();
  await expect(auto.getByText(/Nobody can choose a longer auto-lock than 5 minutes/)).toBeVisible();
  await expect(auto.getByRole("option", { name: "Never without activity" })).toHaveCount(0);
  await expect(auto.getByRole("option", { name: "1 hour without activity" })).toHaveCount(0);
  await auto.getByLabel("Longest auto-lock anyone may choose").selectOption("0");
  await auto.getByLabel(/^Confirm with master password \(auto-lock limit\)/).fill(OWNER.password);
  await auto.getByRole("button", { name: "Save limit" }).click();
  await expect(auto.getByText("The organization no longer limits the auto-lock.")).toBeVisible();
  await expect(auto.getByRole("option", { name: "Never without activity" })).toHaveCount(1);
});

test("a person can keep several vaults, switch between them, rename one and delete it", async ({ page }) => {
  await signIn(page, OWNER);
  const vaultSelect = page.getByLabel("Active vault");
  const chosen = vaultSelect.locator("option:checked");

  // a second vault, with its own items
  await page.getByRole("button", { name: "New vault", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Create a vault" });
  await dialog.getByLabel("Name of the new vault").fill("Work");
  await dialog.getByRole("button", { name: "Create vault" }).click();
  await expect(chosen).toHaveText("Work");
  await expect(page.getByRole("heading", { name: "Work", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "New login" }).click();
  await field(page, "Title").fill("Work only");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText("Work only")).toBeVisible();

  // the other vault does not see it
  await vaultSelect.selectOption({ label: "Personal" });
  await expect(page.getByRole("heading", { name: "Personal", exact: true })).toBeVisible();
  await expect(page.getByText("Work only")).toHaveCount(0);
  await vaultSelect.selectOption({ label: "Work" });
  await expect(page.getByText("Work only")).toBeVisible();

  // rename it
  await page.getByRole("tab", { name: "Vault settings" }).click();
  await field(page, "Vault name").fill("Work stuff");
  await page.getByRole("button", { name: "Rename" }).click();
  await expect(page.getByText('The vault is now called "Work stuff".')).toBeVisible();
  await expect(chosen).toHaveText("Work stuff");
  await expect(page.getByRole("heading", { name: "Work stuff", exact: true })).toBeVisible();

  // delete needs the exact name and the master password; the app falls back to the other vault
  const danger = page.getByRole("button", { name: "Delete vault permanently" });
  await expect(danger).toBeDisabled();
  await field(page, "Type the vault name").fill("Work stuff");
  await page.getByLabel(/^Master password \(to delete the vault\)/).fill(OWNER.password);
  await danger.click();
  await expect(vaultSelect.locator("option")).toHaveCount(1);
  await expect(chosen).toHaveText("Personal");
  await expect(page.getByRole("heading", { name: "Personal", exact: true })).toBeVisible();
});

test("the password is never stored in readable form on the server", async ({ page, request }) => {
  await signIn(page, OWNER);
  await page.getByRole("button", { name: "New login" }).click();
  await field(page, "Title").fill("Leak check");
  await field(page, "Password").fill("PLAINTEXT-MARKER-12345");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText("Leak check")).toBeVisible();

  const res = await page.request.get("/api/v1/vaults");
  const vaults = (await res.json()).vaults as { id: string }[];
  const changes = await page.request.get(`/api/v1/vaults/${vaults[0]!.id}/changes`);
  const text = await changes.text();
  expect(text).not.toContain("PLAINTEXT-MARKER");
  expect(text).not.toContain("Leak check");
  void request;
});

test("a forgotten master password is reset with the Recovery Key", async ({ page }) => {
  await page.goto("/recover");
  await field(page, "Email").fill(OWNER.email);
  await field(page, "Recovery Key").fill("A".repeat(43));
  await field(page, "New master password").fill("brand new password 99");
  await field(page, "Confirm new master password").fill("brand new password 99");
  await page.getByRole("button", { name: "Reset password" }).click();
  await expect(page.getByRole("alert")).toBeVisible(); // wrong key is refused

  await field(page, "Recovery Key").fill(recoveryKey);
  await page.getByRole("button", { name: "Reset password" }).click();
  await expect(page.getByText("Password reset")).toBeVisible();

  OWNER.password = "brand new password 99";
  await signIn(page, OWNER);
  await page.getByLabel("Search").fill("Leak");
  await expect(page.getByText("Leak check")).toBeVisible(); // data survived
});

test("owner invites Bob, shares the vault read-only, then removes him", async ({ page, browser }) => {
  await signIn(page, OWNER);
  await go(page, "/settings");
  await page.getByLabel("Email", { exact: true }).fill(BOB.email);
  await page.getByRole("button", { name: "Create link" }).click();
  const notice = await page.getByRole("status").innerText();
  inviteUrl = notice.match(/https?:\/\/\S+\/register\?token=\S+/)![0].replace(/^https?:\/\/[^/]+/, "");

  const bob = await newPage(browser);
  await bob.goto(inviteUrl);
  await field(bob, "Email").fill(BOB.email);
  await field(bob, "Master password").fill(BOB.password);
  await field(bob, "Confirm master password").fill(BOB.password);
  await bob.getByRole("button", { name: "Register" }).click();
  await expect(bob.getByText("Save your Recovery Key")).toBeVisible();
  await bob.getByRole("button", { name: "I have saved it" }).click();
  await expectVault(bob);

  // the owner shares after checking the fingerprint
  await go(page, "/vault");
  await expect(page.getByText("Sharing")).toBeVisible();
  await page.getByLabel("Colleague's email").fill(BOB.email);
  await page.getByRole("button", { name: "Find" }).click();
  await expect(page.getByText("Check this fingerprint")).toBeVisible();
  await page.getByRole("button", { name: "It matches, share" }).click();
  await expect(page.getByText(`Shared with ${BOB.email}.`)).toBeVisible();

  // Bob signs in again and sees the owner's vault with the decrypted item
  await signOut(bob);
  await signIn(bob, BOB);
  await bob.getByRole("button", { name: /^Notifications/ }).click();
  await expect(bob.getByRole("dialog", { name: "Notifications" }).getByText("A vault was shared with you")).toBeVisible();
  await bob.getByRole("button", { name: /^Notifications/ }).click();
  await bob.getByLabel("Vault").selectOption({ index: 0 });
  await expect(bob.getByText("Leak check")).toBeVisible();
  // read-only: he may look and reveal, but the screen offers nothing that changes or manages (the server refuses it too)
  const leak = bob.getByRole("listitem").filter({ hasText: "Leak check" });
  await expect(leak.getByRole("button", { name: "Show" })).toBeVisible();
  await expect(leak.getByRole("button", { name: "Copy" })).toBeVisible();
  for (const name of ["Edit", "Delete", "Duplicate"]) await expect(leak.getByRole("button", { name })).toHaveCount(0);
  await expect(bob.getByRole("button", { name: "New login" })).toHaveCount(0);
  await expect(bob.getByRole("tab", { name: "Templates" })).toHaveCount(0);
  await expect(bob.getByRole("tab", { name: "Recycle bin" })).toHaveCount(0);
  await expect(bob.getByRole("heading", { name: "Sharing" })).toHaveCount(0);

  // owner removes Bob; the vault key is rotated and the owner still reads everything
  page.once("dialog", (d) => d.accept());
  await page.getByRole("button", { name: "Remove" }).click();
  await expect(page.getByText(/was removed and the vault key was replaced/)).toBeVisible();
  await page.getByLabel("Search").fill("Leak");
  await expect(page.getByText("Leak check")).toBeVisible();
  await page.reload();
  await field(page, "Master password").fill(OWNER.password);
  await page.getByRole("button", { name: "Unlock", exact: true }).click();
  await expect(page.getByText("Leak check")).toBeVisible();

  // Bob can no longer read it
  const res = await bob.request.get("/api/v1/vaults");
  const ids = ((await res.json()).vaults as { id: string }[]).map((v) => v.id);
  const owners = await page.request.get("/api/v1/vaults");
  const ownerVault = ((await owners.json()).vaults as { id: string }[])[0]!.id;
  expect(ids).not.toContain(ownerVault);
});

test("an administrator gives Bob a role and his menu changes without signing in again", async ({ page, browser }) => {
  await signIn(page, OWNER);
  const bob = await newPage(browser);
  await signIn(bob, BOB);
  const menu = (p: Page) => p.getByRole("navigation", { name: "Main" });
  const refreshMenu = (p: Page) => p.evaluate(() => window.dispatchEvent(new Event("focus"))); // the app also does this every minute
  await expect(menu(bob).getByRole("link", { name: "Settings", exact: true })).toBeVisible();
  await expect(menu(bob).getByRole("link", { name: "Audit", exact: true })).toHaveCount(0);
  await expect(menu(bob).getByRole("link", { name: "Roles", exact: true })).toHaveCount(0);

  // the owner makes a role that can read the audit log
  await go(page, "/access/roles");
  await expect(page.getByRole("heading", { name: "Roles", exact: true })).toBeVisible();
  await expect(page.getByText("built in", { exact: true })).toHaveCount(3); // Admin, Auditor and Member
  await page.getByLabel(/^Confirm with master password/).fill(OWNER.password);
  await page.getByRole("button", { name: "New role" }).click();
  await page.getByLabel("Role name").fill("Log reader");
  for (const key of ["logs.menu.view", "logs.read", "audit.read"]) await page.getByRole("checkbox", { name: new RegExp("^" + key.replaceAll(".", "\\.") + " ") }).check();
  await expect(page.getByText("3 selected.")).toBeVisible();
  await page.getByRole("button", { name: "Save role" }).click();
  await expect(page.getByText('Created the role "Log reader".')).toBeVisible();

  // a role cannot carry access to vault contents: those permissions are not even offered
  await page.getByRole("button", { name: "Edit Log reader" }).click();
  await expect(page.getByLabel(/^item\.read/)).toHaveCount(0);
  await page.getByRole("button", { name: "Cancel" }).click();

  // give it to Bob; his menu gains Audit the next time the app asks, and the page works
  await page.getByRole("button", { name: "Change roles of bob@example.com" }).click();
  await page.getByRole("checkbox", { name: "Log reader" }).check();
  await page.getByRole("button", { name: "Save roles" }).click();
  await expect(page.getByText("Updated the roles of bob@example.com.")).toBeVisible();
  await refreshMenu(bob);
  await menu(bob).getByRole("link", { name: "Audit", exact: true }).click();
  await expect(bob.getByRole("heading", { name: "Audit log" })).toBeVisible();
  await expect(menu(bob).getByRole("link", { name: "Roles", exact: true })).toHaveCount(0); // role.read is not in the role

  // delete the role: it disappears from his menu again, and the page he is on sends him somewhere he may go
  page.once("dialog", (d) => d.accept());
  await page.getByRole("button", { name: "Delete role Log reader" }).click();
  await expect(page.getByText('Deleted the role "Log reader".')).toBeVisible();
  await refreshMenu(bob);
  await expect(menu(bob).getByRole("link", { name: "Audit", exact: true })).toHaveCount(0);
  await expect(bob).toHaveURL(/\/(dashboard|vault)$/);
});

test("an attachment is encrypted in the browser, downloads back intact, and can be deleted", async ({ page }) => {
  await signIn(page, OWNER);
  await page.getByRole("listitem").filter({ hasText: "Leak check" }).getByRole("button", { name: "Edit" }).click();
  const secret = "TOP-SECRET-ATTACHMENT-CONTENT-12345";
  const created = page.waitForResponse((r) => r.url().includes("/attachments") && r.request().method() === "POST");
  await page.getByLabel("Attach a file").setInputFiles({ name: "secret.txt", mimeType: "text/plain", buffer: Buffer.from(secret) });
  const attachmentId = ((await (await created).json()) as { id: string }).id;
  await expect(page.getByText("secret.txt")).toBeVisible();

  // the server holds neither the name nor the content
  const content = await page.request.get(`/api/v1/attachments/${attachmentId}/content`);
  expect(content.status()).toBe(200);
  expect((await content.body()).toString("latin1")).not.toContain("TOP-SECRET");
  const items = await (await page.request.get("/api/v1/vaults")).json();
  expect(JSON.stringify(items)).not.toContain("secret.txt");

  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download" }).click();
  const file = await download;
  expect(file.suggestedFilename()).toBe("secret.txt");
  const { readFileSync } = await import("node:fs");
  expect(readFileSync((await file.path())!, "utf8")).toBe(secret);

  page.once("dialog", (d) => d.accept());
  await page.getByRole("listitem").filter({ hasText: "secret.txt" }).getByRole("button", { name: "Delete" }).click();
  await expect(page.getByText("No files attached.")).toBeVisible();
  expect((await page.request.get(`/api/v1/attachments/${attachmentId}/content`)).status()).toBe(404);
});

test("a passkey becomes a second factor, is required at sign-in, and can be removed", async ({ page }) => {
  await signIn(page, OWNER);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });

  await go(page, "/settings");
  const form = page.locator("form").filter({ has: page.getByLabel(/^Passkey name/) });
  await form.getByLabel(/^Passkey name/).fill("Test laptop");
  await form.getByLabel(/^Confirm with master password/).fill(OWNER.password);
  await form.getByRole("button", { name: "Add a passkey" }).click();
  await expect(page.getByText(/Passkey added/)).toBeVisible();
  await expect(page.getByText("Test laptop")).toBeVisible();

  // from now on the password alone is not enough
  await signOut2(page);
  clearRateLimits();
  await page.goto("/login");
  await field(page, "Email").fill(OWNER.email);
  await field(page, "Master password").fill(OWNER.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("button", { name: "Use a passkey" })).toBeVisible();
  await page.getByRole("button", { name: "Use a passkey" }).click();
  await expectVault(page);

  // removing it restores password-only sign-in
  await go(page, "/settings");
  page.once("dialog", (d) => d.accept(OWNER.password));
  await page.getByRole("listitem").filter({ hasText: "Test laptop" }).getByRole("button", { name: "Remove" }).click();
  await expect(page.getByText("No passkeys yet.")).toBeVisible();
  await go(page, "/vault");
  await page.getByRole("button", { name: /^Notifications/ }).click();
  await expect(page.getByRole("dialog", { name: "Notifications" }).getByText("A passkey was removed")).toBeVisible();
});

test("a passkey with PRF signs in without the master password and unlocks the vault", async ({ page }) => {
  await signIn(page, OWNER);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", ctap2Version: "ctap2_1", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, hasPrf: true, automaticPresenceSimulation: true },
  });

  await go(page, "/settings");
  const form = page.locator("form").filter({ has: page.getByLabel(/^Passkey name/) });
  await form.getByLabel(/^Passkey name/).fill("Sign-in key");
  await form.getByLabel(/^Confirm with master password/).fill(OWNER.password);
  await form.getByLabel(/^Let this passkey sign me in/).check();
  await form.getByRole("button", { name: "Add a passkey" }).click();
  await expect(page.getByText(/can now sign you in without your master password/)).toBeVisible();
  await expect(page.getByRole("listitem").filter({ hasText: "Sign-in key" }).getByText("sign-in", { exact: true })).toBeVisible();

  // no password typed: the passkey proves identity and its PRF output opens the vault
  await signOut2(page);
  await page.goto("/login");
  await field(page, "Email").fill(OWNER.email);
  await page.getByRole("button", { name: "Sign in with a passkey" }).click();
  await expectVault(page);
  await page.getByLabel("Search").fill("Leak");
  await expect(page.getByText("Leak check")).toBeVisible(); // decrypted, so the Account Key really came from the passkey

  // removing it takes the shortcut away
  await go(page, "/settings");
  page.once("dialog", (d) => d.accept(OWNER.password));
  await page.getByRole("listitem").filter({ hasText: "Sign-in key" }).getByRole("button", { name: "Remove" }).click();
  await expect(page.getByText("No passkeys yet.")).toBeVisible();
});

test("recovery escrow: opt-in, an administrator issues a new Recovery Key, and the member picks their own password", async ({ page, browser }) => {
  await signIn(page, OWNER);
  await go(page, "/settings");
  const escrow = page.locator("section").filter({ has: page.getByRole("heading", { name: "Organization recovery escrow" }) });
  await expect(escrow.getByText(/Escrow is off/)).toBeVisible();
  await escrow.getByLabel("Confirm with master password").fill(OWNER.password);
  await escrow.getByRole("button", { name: "Enable escrow" }).click();
  const shown = escrow.getByRole("alert").filter({ hasText: "Escrow Key (shown once)" });
  await expect(shown).toBeVisible();
  const escrowKey = (await shown.locator("code").innerText()).trim();
  await shown.getByRole("button", { name: "I stored it" }).click();
  await expect(escrow.getByText(/Escrow is on/)).toBeVisible();

  // Bob chooses to join; nobody can do it for him
  const bob = await newPage(browser);
  await signIn(bob, BOB);
  await go(bob, "/settings");
  const bobEscrow = bob.locator("section").filter({ has: bob.getByRole("heading", { name: "Organization recovery escrow" }) });
  await expect(bobEscrow.getByText("You are not enrolled.", { exact: false })).toBeVisible();
  await bobEscrow.getByRole("button", { name: "Enrol me in escrow" }).click();
  await expect(bobEscrow.getByText("You are enrolled.", { exact: true }).first()).toBeVisible();

  // the owner lists enrolled members, opens Bob's copy with the offline key and issues a Recovery Key
  await escrow.getByLabel("Confirm with master password", { exact: true }).fill(OWNER.password);
  await escrow.getByRole("button", { name: "Show enrolled members" }).click();
  await escrow.getByLabel("Member").selectOption({ label: BOB.email });
  await escrow.getByLabel("Escrow Key", { exact: true }).fill(escrowKey);
  await escrow.getByLabel("Confirm again with master password").fill(OWNER.password);
  await escrow.getByRole("button", { name: "Issue a new Recovery Key" }).click();
  const issued = escrow.getByRole("alert").filter({ hasText: "New Recovery Key for the member" });
  await expect(issued).toBeVisible();
  const bobsKey = (await issued.locator("code").innerText()).trim();
  await issued.getByRole("button", { name: "I stored it" }).click();

  // Bob uses it on the normal recovery page and keeps all of his data
  const fresh = await newPage(browser);
  await fresh.goto("/recover");
  await field(fresh, "Email").fill(BOB.email);
  await field(fresh, "Recovery Key").fill(bobsKey);
  BOB.password = "bob recovered password 1";
  await field(fresh, "New master password").fill(BOB.password);
  await field(fresh, "Confirm new master password").fill(BOB.password);
  await fresh.getByRole("button", { name: "Reset password" }).click();
  await expect(fresh.getByText("Password reset")).toBeVisible();
  await signIn(fresh, BOB);
  await fresh.getByRole("button", { name: /^Notifications/ }).click();
  await expect(fresh.getByRole("dialog", { name: "Notifications" }).getByText("An administrator issued a new Recovery Key for your account")).toBeVisible();

  // turning escrow off deletes every copy
  await escrow.getByLabel("Confirm with master password to disable").fill(OWNER.password);
  await escrow.getByRole("button", { name: "Disable escrow and delete all copies" }).click();
  await expect(escrow.getByText("Escrow is off and every enrolled copy was deleted.")).toBeVisible();
});

test("import a CSV, export it encrypted, and see both in the audit log", async ({ page }) => {
  await signIn(page, OWNER);
  await go(page, "/vault");
  await page.getByRole("link", { name: "Import/Export" }).click();
  await page.locator('input[type="file"]').setInputFiles({
    name: "logins.csv",
    mimeType: "text/csv",
    buffer: Buffer.from(["name,url,username,password,note", 'GitHub,https://github.com,me,pw-12345-AAA,"hello, world"', ""].join("\n")),
  });
  await page.getByRole("button", { name: "Import", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("Imported 1 items");

  await page.locator('input[name="password"][autocomplete="new-password"]').fill("export password 1234");
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download encrypted file" }).click();
  const file = await download;
  expect(file.suggestedFilename()).toBe("vault-export.pmx.json");
  const body = await (await import("node:fs")).promises.readFile((await file.path())!, "utf8");
  expect(body).not.toContain("pw-12345-AAA");
  expect(JSON.parse(body).format).toBe("pm-export");

  await go(page, "/audit");
  await expect(page.getByText("transfer.import").first()).toBeVisible();
  await expect(page.getByText("transfer.export_encrypted").first()).toBeVisible();
  await expect(page.getByText("sharing.revoke").first()).toBeVisible();
  await page.getByRole("button", { name: "Verify integrity" }).click();
  await expect(page.getByText("The audit chain is intact.")).toBeVisible();

  // retention: needs the master password, enforces the minimum, keeps the chain verifiable
  const retention = page.locator("form").filter({ has: page.getByLabel(/^Keep events for/) });
  await retention.getByLabel(/^Confirm with master password/).fill(OWNER.password);
  await retention.getByRole("button", { name: "Show settings" }).click();
  await expect(page.getByText(/Keeping everything\./)).toBeVisible();
  await retention.getByLabel(/^Keep events for/).fill("30");
  await retention.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("Events older than 30 days will be removed.")).toBeVisible();
  await retention.getByRole("button", { name: "Purge now" }).click();
  await expect(page.getByText(/old events removed/)).toBeVisible();
  await page.getByRole("button", { name: "Verify integrity" }).click();
  await expect(page.getByText("The audit chain is intact.")).toBeVisible();

  await go(page, "/dashboard");
  await expect(page.getByText(/items checked/)).toBeVisible();
});

test("two-step verification: enable, sign in with a code, backup code works once", async ({ page }) => {
  await signIn(page, OWNER);
  await go(page, "/settings");
  await field(page, "Master password").first().fill(OWNER.password);
  await page.getByRole("button", { name: "Set up" }).click();
  const secret = (await page.locator("code").filter({ hasText: /^[A-Z2-7]{20,}$/ }).first().innerText()).trim();
  await field(page, "Code").fill(totp(secret));
  await page.getByRole("button", { name: "Turn on" }).click();
  await expect(page.getByText("Backup codes (shown once)")).toBeVisible();
  const backup = (await page.locator("li.font-mono, ul.font-mono li").first().innerText()).trim();
  expect(backup).toMatch(/^[0-9a-f]{5}-[0-9a-f]{5}$/);
  await page.getByRole("button", { name: "I saved them" }).click();
  await signOut2(page);

  // password alone is not enough, a wrong code is refused, the right one works
  await page.goto("/login");
  await field(page, "Email").fill(OWNER.email);
  await field(page, "Master password").fill(OWNER.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await field(page, "Verification code").fill("000000");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("alert")).toBeVisible();
  await field(page, "Verification code").fill(backup);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expectVault(page);

  // the same backup code cannot be used again
  await signOut2(page);
  await page.goto("/login");
  await field(page, "Email").fill(OWNER.email);
  await field(page, "Master password").fill(OWNER.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await field(page, "Verification code").fill(backup);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("alert")).toBeVisible();
});

async function signOut2(page: Page) {
  await go(page, "/vault");
  await signOut(page);
}

