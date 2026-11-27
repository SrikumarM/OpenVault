import { execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { resolve } from "node:path";
import { deflateSync } from "node:zlib";
import { expect, test, type Browser, type Locator, type Page } from "@playwright/test";

// Accounts are made with one password, which also unlocks the data (a separate vault passphrase is optional, in Your account).
const OWNER = { email: "owner@example.com", password: "owner account password 1", passphrase: "owner account password 1" };
const BOB = { email: "bob@example.com", password: "bob account password 123", passphrase: "bob account password 123" };

function clearRateLimits() {
  execFileSync("node", [resolve(__dirname, "../../api/scripts/clear-rate-limits.cjs")], { cwd: resolve(__dirname, "../../api") });
}

// Hints are part of the accessible name, so match the label as a whole leading phrase.
const field = (page: Page, label: string) => page.getByLabel(new RegExp("^" + label));

async function expectVault(page: Page) {
  await expect(page).toHaveURL(/\/vault$/);
}

/** After a reload (or the auto-lock), the vault waits for the account password (or a separate passphrase, if set). */
async function unlockWith(page: Page, secret: string) {
  await page.getByLabel(/^(Vault passphrase|Account password)/).fill(secret);
  await page.getByRole("button", { name: "Unlock", exact: true }).click();
}

/** Fills the password of a new account (or a recovery): the password and its confirmation. */
async function chooseSecrets(page: Page, who: { password: string }, prefix = "") {
  await field(page, prefix ? `${prefix}account password` : "Account password").fill(who.password);
  await field(page, `Confirm ${prefix.toLowerCase()}account password`).fill(who.password);
}

async function signIn(page: Page, who: { email: string; password: string; passphrase: string }, code?: string) {
  clearRateLimits();
  await page.goto("/login");
  await field(page, "Email").fill(who.email);
  await field(page, "Account password").fill(who.password);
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
  const nav = page.getByRole("navigation", { name: "Main" });
  // Vaults are opened from their cards on the Vaults page; the first of your own is the one these tests work in.
  if (href === "/vault") {
    await nav.locator('a[href="/vaults"]').click();
    await page.getByRole("table", { name: "Your vaults and the vaults shared with you" }).getByRole("button", { name: /^Open / }).first().click();
  }
  else if (href === "/account") await page.getByRole("link", { name: "Your account" }).first().click();
  else {
    // The menu follows the vault being worked in, so it can change under a click that is already on its way (and the
    // click lands on something else): click again until the page is the one asked for. Each click gets long enough to
    // finish, since clicking again cancels a page that is still loading.
    const where = new RegExp(href + "$");
    await expect(async () => {
      if (!where.test(new URL(page.url()).pathname)) await nav.locator(`a[href="${href}"]`).click();
      await expect(page).toHaveURL(where, { timeout: 15_000 });
    }).toPass({ timeout: 60_000 });
  }
  await expect(page).toHaveURL(new RegExp(href + "$"));
}

/** The app's own popup on top: a confirmation, a question, or the account password when the server wants it. */
const appDialog = (page: Page) => page.locator("form[data-app-dialog]").last();

/** Confirms the in-app dialog on top; when it also asks for the account password (due every 5 minutes), gives it. */
async function accept(page: Page, password = OWNER.password) {
  const d = appDialog(page);
  await expect(d).toBeVisible();
  const pw = d.locator('input[type="password"]');
  if (await pw.count()) await pw.fill(password);
  await d.locator('button[type="submit"]').click();
}

/**
 * The account password, only if the app asks for it (it does when the last confirmation is over 5 minutes old). With
 * `done`, waits for whichever comes first: the popup, or the result.
 */
async function passwordIfAsked(page: Page, done?: Locator, password = OWNER.password) {
  const d = appDialog(page);
  if (done) await expect(d.or(done).first()).toBeVisible();
  else await d.waitFor({ state: "visible", timeout: 4000 }).catch(() => undefined);
  if (!(await d.isVisible())) return;
  const pw = d.locator('input[type="password"]');
  if (await pw.count()) await pw.fill(password);
  await d.locator('button[type="submit"]').click();
  if (done) await expect(done).toBeVisible();
}

/** Answers the in-app prompt on top (it replaced window.prompt). */
/** Add user has three steps (details, permissions, review); this goes from the first to the last. */
async function toReview(dialog: Locator) {
  await dialog.getByRole("button", { name: "Next" }).click();
  await expect(dialog.getByRole("heading", { name: /^What .+ can do$/ })).toBeVisible();
  await dialog.getByRole("button", { name: "Next" }).click();
  await expect(dialog.getByRole("heading", { name: "Review and create" })).toBeVisible();
}

async function answer(page: Page, text: string) {
  const d = appDialog(page);
  await expect(d).toBeVisible();
  // a confirmation while the password still counts has no field: then there is nothing to type
  const input = d.locator("input");
  if (await input.count()) await input.first().fill(text);
  await d.locator('button[type="submit"]').click();
}

/** Runs an action from an item's "..." menu. */
async function rowAction(page: Page, title: string, action: string) {
  await page.getByRole("button", { name: `More actions for ${title}`, exact: true }).click();
  await page.getByRole("menuitem", { name: action }).click();
}

/** The recycle bin is the last entry of the folder pane; "All items" leads back to the list. */
const openBin = (page: Page) => page.getByRole("button", { name: /^Recycle bin/ }).click();
const allItems = (page: Page) => page.getByRole("button", { name: /^All items/ }).click();
const backToItems = (page: Page) => page.getByRole("button", { name: "Back to items" }).click();
/** Settings is a list of sections down the left (not tabs). */
const settingsTab = (page: Page, name: string) => page.getByRole("navigation", { name: "Settings sections" }).getByRole("button", { name, exact: true }).click();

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

// The dev server compiles a page the first time it is asked for, which can take a minute on a busy machine. Asking for
// every page once up front keeps that out of the tests (a click that waits on a compile looks like a broken link).
const ROUTES = ["/login", "/setup", "/register", "/recover", "/dashboard", "/vault", "/vaults", "/templates", "/sharing", "/sharing/by-me", "/transfer", "/generator", "/audit", "/access/users", "/access/roles", "/settings", "/account"];
test.beforeAll(async ({}, info) => {
  test.setTimeout(600_000);
  for (const route of ROUTES) await fetch(new URL(route, info.project.use.baseURL), { redirect: "manual" });
});

let recoveryKey = "";
let inviteUrl = "";

test("first-run setup creates the owner and shows the Recovery Key once", async ({ page }) => {
  await page.goto("/");
  await expect(page).toHaveURL(/\/setup$/);
  await field(page, "Organization name").fill("Acme");
  await field(page, "Email").fill(OWNER.email);
  await chooseSecrets(page, OWNER);
  await field(page, "Setup token").fill(process.env.SETUP_TOKEN!);
  await page.getByRole("button", { name: "Create account" }).click();

  await expect(page.getByText("Save your Recovery Key")).toBeVisible();
  recoveryKey = (await page.locator("code").first().innerText()).trim();
  expect(recoveryKey.length).toBeGreaterThan(30);
  await expect(page.getByRole("button", { name: "Continue" })).toBeDisabled();
  await page.getByLabel("I have stored it somewhere safe").check();
  await page.getByRole("button", { name: "Continue" }).click();
  await expectVault(page);

  // no vault is made for you: the first one is a choice
  await expect(page.getByRole("heading", { name: "Create your first vault" })).toBeVisible();
  await page.getByRole("button", { name: "Create a vault" }).click();
  const first = page.getByRole("dialog", { name: "New vault" });
  await first.getByLabel(/^Name/).fill("Personal");
  await first.getByRole("button", { name: "Create vault" }).click();
  await expect(page.getByRole("heading", { name: "Personal" })).toBeVisible();

  // setup cannot be run a second time
  await page.goto("/setup");
  await field(page, "Organization name").fill("Evil");
  await field(page, "Email").fill("evil@example.com");
  await chooseSecrets(page, { password: "another long password 1" });
  await field(page, "Setup token").fill(process.env.SETUP_TOKEN!);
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

  // reload drops the keys: the vault is locked until the account password is entered again
  await page.reload();
  await expect(page).toHaveURL(/\/login$/);
  await expect(page.getByText("Vault locked")).toBeVisible();
  await unlockWith(page, "wrong passphrase");
  await expect(page.getByRole("alert")).toBeVisible();
  await unlockWith(page, OWNER.passphrase);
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

  await rowAction(page, "Router (home)", "Move to recycle bin");
  await accept(page);
  await expect(page.getByText("Router (home)")).toHaveCount(0);
});

test("history keeps earlier versions and the recycle bin brings a deleted login back", async ({ page }) => {
  await signIn(page, OWNER);

  // the login deleted in the previous test is in the recycle bin, not gone
  await openBin(page);
  await expect(page.getByText("Router (home)")).toBeVisible();
  await page.getByRole("button", { name: "Restore" }).click();
  await expect(page.getByText(/Restored "Router \(home\)"/)).toBeVisible();
  await allItems(page);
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
  await rowAction(page, "Router", "Move to recycle bin");
  await accept(page);
  await openBin(page);
  await page.getByRole("button", { name: "Delete permanently" }).click();
  await accept(page);
  await expect(page.getByText("The recycle bin is empty", { exact: true })).toBeVisible();
  await allItems(page);
});

test("templates live outside vaults: a folder offers one first, items keep their fields, and folders go to the bin as a batch", async ({ page }) => {
  await signIn(page, OWNER);

  // design a template in your own library, from a blank start
  await go(page, "/templates");
  await page.getByRole("button", { name: "New template in My templates" }).click();
  await page.getByLabel("Template name").fill("Server login");
  await page.getByLabel("Label of field 1").fill("Host");
  await page.getByRole("button", { name: "Add field" }).click();
  await page.getByLabel("Label of field 2").fill("Root password");
  await page.getByLabel("Type of field 2").selectOption("password");
  await page.getByRole("button", { name: "Add field" }).click();
  await page.getByLabel("Label of field 3").fill("Environment");
  await page.getByLabel("Type of field 3").selectOption("select");
  await page.getByLabel("Choices of field 3").fill("prod\nstaging");
  // the preview is the real form
  await page.getByRole("tab", { name: "Preview" }).click();
  await expect(page.getByRole("region", { name: "Template editor" }).getByLabel("Environment")).toBeVisible();
  await page.getByRole("tab", { name: "Fields" }).click();
  await page.getByRole("button", { name: "Create template" }).click();
  await expect(page.getByText('Saved "Server login".')).toBeVisible();

  // a folder that offers it first
  await go(page, "/vault");
  await page.getByRole("button", { name: "New folder", exact: true }).click();
  await page.getByLabel("New folder name").fill("Servers");
  await page.getByLabel("New folder name").press("Enter");
  await page.getByRole("button", { name: "Servers", exact: true }).click();
  await page.getByRole("button", { name: "Servers", exact: true }).hover();
  await page.getByRole("button", { name: "Actions for folder Servers" }).click();
  await page.getByRole("menuitem", { name: /^Template for new items/ }).click();
  const folderTpl = page.getByRole("dialog", { name: 'Template for new items in "Servers"' });
  await folderTpl.getByLabel("Template").selectOption({ label: "Server login: host, root password, environment" });
  await folderTpl.getByRole("button", { name: "Save" }).click();
  await expect(page.getByTitle("New items here start as: Server login")).toBeVisible(); // saved and reloaded

  // new items there show the template's fields instead of the classic login form
  await page.getByRole("button", { name: "New Server login" }).click();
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

  // the library template stays editable; the next new item gets the new field, the existing one keeps its own
  await go(page, "/templates");
  await page.getByRole("button", { name: /^Server login/ }).click();
  await page.getByRole("button", { name: "Add field" }).click();
  await page.getByLabel("Label of field 4").fill("Port");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText('Saved "Server login".')).toBeVisible();
  await go(page, "/vault");
  await page.getByRole("button", { name: "Servers", exact: true }).click();
  await page.getByRole("button", { name: "New Server login" }).click();
  await expect(field(page, "Port")).toBeVisible();
  await page.getByRole("button", { name: "Cancel" }).click();
  await page.getByRole("button", { name: "Edit" }).first().click();
  await expect(field(page, "Port")).toHaveCount(0);
  await page.getByRole("button", { name: "Cancel" }).click();

  // the "New" menu offers every template, wherever you are
  await allItems(page);
  await page.getByRole("button", { name: "New item from a template" }).click();
  await expect(page.getByRole("menuitem", { name: /^Server login/ })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: /^Database/ })).toBeVisible(); // built-in, nothing to create first
  await page.keyboard.press("Escape");

  // the vault itself can offer a template first; the item form can still switch to another
  await page.getByRole("button", { name: "Vault actions for Personal" }).click();
  await page.getByRole("menuitem", { name: /^Template for new items/ }).click();
  const vaultTpl = page.getByRole("dialog", { name: "Template for new items" });
  await vaultTpl.getByLabel("Template").selectOption({ label: "Server: hostname, ip address, operating system" });
  await vaultTpl.getByRole("button", { name: "Save" }).click();
  await page.getByRole("button", { name: "New Server", exact: true }).click();
  await expect(field(page, "Hostname")).toBeVisible();
  await page.getByLabel("Template", { exact: true }).selectOption({ label: "Database: database type, host, port" });
  await expect(field(page, "Port")).toBeVisible();
  await expect(field(page, "Hostname")).toHaveCount(0);
  await page.getByRole("button", { name: "Cancel" }).click();
  await page.getByRole("button", { name: "Vault actions for Personal" }).click();
  await page.getByRole("menuitem", { name: /^Template for new items/ }).click();
  await vaultTpl.getByLabel("Template").selectOption({ label: "Login: username, password, website" });
  await vaultTpl.getByRole("button", { name: "Save" }).click();
  await expect(page.getByRole("button", { name: "New login", exact: true })).toBeVisible();

  // duplicate keeps the template
  await page.getByRole("button", { name: "Servers", exact: true }).click();
  await rowAction(page, "Prod DB", "Duplicate");
  await expect(page.getByText("Prod DB (copy)")).toBeVisible();

  // deleting the folder takes everything in it to the bin together
  await page.getByRole("button", { name: "Servers", exact: true }).hover();
  await page.getByRole("button", { name: "Actions for folder Servers" }).click();
  await page.getByRole("menuitem", { name: "Move to recycle bin" }).click();
  await accept(page);
  await expect(page.getByRole("button", { name: "Servers", exact: true })).toHaveCount(0); // the delete has finished
  await openBin(page);
  await expect(page.getByText("Prod DB (copy)")).toBeVisible();
  await expect(page.getByText("with folder Servers")).toHaveCount(2);
  await page.getByRole("listitem").filter({ hasText: "Folder ·" }).getByRole("button", { name: "Restore" }).click();
  await expect(page.getByText(/Restored the folder "Servers"/)).toBeVisible();
  await expect(page.getByText("The recycle bin is empty", { exact: true })).toBeVisible();

  // clean up: erase everything, then delete the template (items made from it would have kept their fields)
  await allItems(page);
  await page.getByRole("button", { name: "Servers", exact: true }).hover();
  await page.getByRole("button", { name: "Actions for folder Servers" }).click();
  await page.getByRole("menuitem", { name: "Move to recycle bin" }).click();
  await accept(page);
  await expect(page.getByRole("button", { name: "Servers", exact: true })).toHaveCount(0); // the delete has finished
  await openBin(page);
  await page.getByRole("button", { name: "Empty bin" }).click();
  await accept(page);
  await expect(page.getByText("The recycle bin is empty", { exact: true })).toBeVisible();
  await go(page, "/templates");
  await page.getByRole("button", { name: /^Server login/ }).click();
  await page.getByRole("button", { name: "More actions for Server login" }).click();
  await page.getByRole("menuitem", { name: "Delete template" }).click();
  await accept(page);
  await expect(page.getByText('Deleted "Server login".')).toBeVisible();
  await go(page, "/vault");
});

test("the vault locks itself after a quiet period, with a warning first", async ({ page }) => {
  await signIn(page, OWNER);

  // the setting lives on this device
  await go(page, "/settings");
  await settingsTab(page, "Preferences");
  const auto = page.locator("section").filter({ has: page.getByRole("heading", { name: "Auto-lock", exact: true }) });
  await auto.getByLabel("Lock the vault after").selectOption("15");
  expect(await page.evaluate(() => JSON.parse(window.localStorage.getItem("pm.autolock") ?? "{}").minutes)).toBe(15);

  // a very short period (12 s), written the way the settings page stores it; a reload locks, so unlock again
  await page.evaluate(() => window.localStorage.setItem("pm.autolock", JSON.stringify({ minutes: 0.2, lockWhenHidden: false, hiddenMinutes: 1 })));
  await page.reload();
  await expect(page.getByText("Vault locked")).toBeVisible();
  await unlockWith(page, OWNER.passphrase);
  await expectVault(page);

  // close to the limit a warning appears, and "Stay unlocked" restarts the clock
  await expect(page.getByRole("alertdialog", { name: "Auto-lock warning" })).toBeVisible();
  await page.getByRole("button", { name: "Stay unlocked" }).click();
  await expect(page.getByRole("alertdialog", { name: "Auto-lock warning" })).toHaveCount(0);

  // left alone, it locks and asks for the account password again
  await expect(page.getByText("Vault locked")).toBeVisible({ timeout: 40_000 });
  await expect(page).toHaveURL(/\/login$/);
});

test("you can see where you are signed in, end other sessions, and an organization can cap the auto-lock", async ({ page, browser }) => {
  await signIn(page, OWNER);
  await go(page, "/account");
  const row = page.getByRole("listitem").filter({ has: page.getByText("Devices and sessions", { exact: true }) });
  const list = page.getByRole("list", { name: "Your sessions" });
  const endOthers = async () => {
    await row.getByRole("button", { name: "End all others" }).click();
    await answer(page, OWNER.password);
  };

  // earlier tests left sessions open: start from a clean slate by ending them all
  await endOthers();
  await expect(page.getByText(/Ended \d+ other sessions?\./)).toBeVisible();
  await expect(list.getByRole("listitem")).toHaveCount(1);

  const second = await newPage(browser);
  await signIn(second, OWNER);
  await go(page, "/vault");
  await go(page, "/account");
  await expect(list.getByRole("listitem")).toHaveCount(2);
  await expect(list.getByText("this device")).toBeVisible();

  await list.getByRole("button", { name: /^End the session on/ }).click();
  await expect(page.getByText(/Ended the session on/)).toBeVisible();
  await expect(list.getByRole("listitem")).toHaveCount(1);
  await second.reload(); // the other browser finds out the next time it talks to the server
  await expect(second).toHaveURL(/\/login$/);
  await expect(second.getByRole("button", { name: "Sign in", exact: true })).toBeVisible();

  // ending all the others asks for the account password
  const third = await newPage(browser);
  await signIn(third, OWNER);
  await go(page, "/vault");
  await go(page, "/account");
  await endOthers();
  await expect(page.getByText("Ended 1 other session.")).toBeVisible();
  await third.reload();
  await expect(third).toHaveURL(/\/login$/);

  await go(page, "/settings");
  // an organization limit (Settings → Security) narrows what people can choose (Preferences), and can be lifted again
  const auto = page.locator("section").filter({ has: page.getByRole("heading", { name: "Auto-lock", exact: true }) });
  const limit = page.locator("section").filter({ has: page.getByRole("heading", { name: "Auto-lock limit" }) });
  await settingsTab(page, "Preferences");
  await expect(auto.getByRole("option", { name: "Never without activity" })).toHaveCount(1);
  await settingsTab(page, "Security");
  await limit.getByLabel("Longest auto-lock anyone may choose").selectOption("5");
  await limit.getByRole("button", { name: "Save limit" }).click();
  await passwordIfAsked(page, limit.getByText(/Nobody can choose a longer auto-lock than 5 minutes/));
  await settingsTab(page, "Preferences");
  await expect(auto.getByRole("option", { name: "Never without activity" })).toHaveCount(0);
  await expect(auto.getByRole("option", { name: "1 hour without activity" })).toHaveCount(0);
  await settingsTab(page, "Security");
  await limit.getByLabel("Longest auto-lock anyone may choose").selectOption("0");
  await limit.getByRole("button", { name: "Save limit" }).click();
  await passwordIfAsked(page, limit.getByText("The organization no longer limits the auto-lock."));
  await settingsTab(page, "Preferences");
  await expect(auto.getByRole("option", { name: "Never without activity" })).toHaveCount(1);
});

test("several vaults: create one, move an item into another, rename, and delete it", async ({ page }) => {
  await signIn(page, OWNER);
  const cards = page.getByRole("table", { name: "Your vaults and the vaults shared with you" });

  // the back button leads to the vault cards; a second vault, with its own colour
  await page.getByRole("link", { name: "Back to all vaults" }).click();
  await expect(page).toHaveURL(/\/vaults$/);
  await page.getByRole("button", { name: "New vault", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "New vault" });
  await dialog.getByLabel(/^Name/).fill("Infrastructure");
  await dialog.getByTitle("Plum").click();
  await dialog.getByRole("button", { name: "Create vault" }).click();
  await expect(page.getByRole("heading", { name: "Infrastructure", exact: true })).toBeVisible();

  // an item made here moves to Personal with its history; only its keys are wrapped again
  await page.getByRole("button", { name: "New login" }).click();
  await field(page, "Title").fill("Core switch");
  await field(page, "Password").fill("SWITCH-SECRET-1");
  await page.getByRole("button", { name: "Save" }).click();
  await page.getByRole("button", { name: "Edit" }).click();
  await field(page, "Password").fill("SWITCH-SECRET-2");
  await page.getByRole("button", { name: "Save" }).click();
  await rowAction(page, "Core switch", "Move to another vault…");
  const move = page.getByRole("dialog", { name: 'Move "Core switch" to another vault' });
  await move.getByRole("radio", { name: /Personal/ }).check({ force: true });
  await expect(move.getByText(/its 1 earlier version/)).toBeVisible();
  await move.getByRole("button", { name: "Move item" }).click();
  await expect(page.getByText('Moved "Core switch" to Personal.')).toBeVisible();
  await expect(page.getByText("Core switch")).toHaveCount(0);

  await page.getByRole("link", { name: "Back to all vaults" }).click();
  await cards.getByRole("button", { name: "Open Personal" }).click();
  await expect(page.getByRole("heading", { name: "Personal", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Show" }).last().click();
  await expect(page.getByText("SWITCH-SECRET-2")).toBeVisible();
  await rowAction(page, "Core switch", "Move to recycle bin");
  await accept(page);
  await openBin(page);
  await page.getByRole("button", { name: "Delete permanently" }).click();
  await accept(page);
  await allItems(page);

  // renaming keeps the colour (in the vault's details: there is no separate Vault settings any more); the vaults page lists both
  const rename = async (from: string, to: string) => {
    await page.getByRole("button", { name: `Vault actions for ${from}` }).click();
    await expect(page.getByRole("menuitem", { name: "Vault settings" })).toHaveCount(0);
    await page.getByRole("menuitem", { name: "Edit name, colour and icon" }).click();
    const details = page.getByRole("dialog", { name: "Vault details" });
    await details.getByLabel(/^Name/).fill(to);
    await details.getByRole("button", { name: "Save" }).click();
    await expect(page.getByRole("heading", { name: to, exact: true })).toBeVisible();
  };
  await rename("Personal", "My logins");
  await rename("My logins", "Personal");
  await page.getByRole("link", { name: "Vaults", exact: true }).click();
  await expect(page.getByRole("table", { name: "Your vaults and the vaults shared with you" })).toContainText("Infrastructure");
  await expect(page.getByRole("table", { name: "Your vaults and the vaults shared with you" })).toContainText("Personal");

  // deleting asks for the name, and the account password when it is due
  await page.getByRole("button", { name: "Actions for Infrastructure" }).click();
  await page.getByRole("menuitem", { name: "Delete vault" }).click();
  const del = page.getByRole("dialog", { name: 'Delete "Infrastructure"?' });
  await expect(del.getByRole("button", { name: "Delete vault" })).toBeDisabled();
  await del.getByLabel(/^Type the vault name/).fill("Infrastructure");
  await del.getByRole("button", { name: "Delete vault" }).click();
  await passwordIfAsked(page);
  await expect(del).toHaveCount(0);
  await expect(page.getByRole("table", { name: "Your vaults and the vaults shared with you" })).not.toContainText("Infrastructure");
  await expect(cards.getByRole("button", { name: /^Open / })).toHaveCount(1);

  // the last one cannot go
  await page.getByRole("button", { name: "Actions for Personal" }).click();
  await expect(page.getByRole("menuitem", { name: /Delete vault/ })).toBeDisabled();
  await page.keyboard.press("Escape");
  await cards.getByRole("button", { name: "Open Personal" }).click();
  await expectVault(page);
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

test("a forgotten account password is reset with the Recovery Key", async ({ page }) => {
  await page.goto("/recover");
  await field(page, "Email").fill(OWNER.email);
  await field(page, "Recovery Key").fill("A".repeat(43));
  await chooseSecrets(page, { password: "brand new password 99" }, "New ");
  await page.getByRole("button", { name: "Reset password" }).click();
  await expect(page.getByRole("alert")).toBeVisible(); // wrong key is refused

  await field(page, "Recovery Key").fill(recoveryKey);
  await page.getByRole("button", { name: "Reset password" }).click();
  await expect(page.getByText("Password reset")).toBeVisible();

  OWNER.password = "brand new password 99";
  OWNER.passphrase = "brand new password 99";
  await signIn(page, OWNER);
  await page.getByLabel("Search").fill("Leak");
  await expect(page.getByText("Leak check")).toBeVisible(); // data survived
});

test("owner invites Bob, shares the vault read-only, then removes him", async ({ page, browser }) => {
  await signIn(page, OWNER);
  await go(page, "/access/users");
  await page.getByRole("button", { name: "Add user" }).click();
  const add = page.getByRole("dialog", { name: "Add user" });
  await add.getByLabel(/^Email/).fill(BOB.email);
  await toReview(add);
  await add.getByRole("button", { name: "Create invitation" }).click();
  const link = await page.locator("code").filter({ hasText: /\/register\?token=/ }).innerText();
  inviteUrl = link.match(/https?:\/\/\S+\/register\?token=\S+/)![0].replace(/^https?:\/\/[^/]+/, "");

  const bob = await newPage(browser);
  await bob.goto(inviteUrl);
  await field(bob, "Email").fill(BOB.email);
  await chooseSecrets(bob, BOB);
  await bob.getByRole("button", { name: "Register" }).click();
  await expect(bob.getByText("Save your Recovery Key")).toBeVisible();
  await bob.getByLabel("I have stored it somewhere safe").check();
  await bob.getByRole("button", { name: "Continue" }).click();
  await expectVault(bob);

  // the owner shares after checking the fingerprint
  await go(page, "/vault");
  await page.getByRole("button", { name: "Share", exact: true }).click();
  const share = page.getByRole("dialog", { name: "Share this vault" });
  await expect(share).toBeVisible();
  await share.getByLabel("Colleague's email").fill(BOB.email);
  await page.getByRole("button", { name: "Find", exact: true }).click();
  await expect(page.getByText("Check this fingerprint")).toBeVisible();
  await page.getByRole("button", { name: "It matches, share" }).click();
  await expect(page.getByText(`Shared with ${BOB.email}.`)).toBeVisible();

  // Bob signs in again and sees the owner's vault with the decrypted item
  await signOut(bob);
  await signIn(bob, BOB);
  await bob.getByRole("button", { name: /^Notifications/ }).click();
  await expect(bob.getByRole("dialog", { name: "Notifications" }).getByText("A vault was shared with you")).toBeVisible();
  await bob.getByRole("button", { name: /^Notifications/ }).click();
  await bob.getByRole("navigation", { name: "Main" }).locator('a[href="/vaults"]').click();
  await bob.getByRole("table", { name: "Your vaults and the vaults shared with you" }).getByRole("button", { name: "Open Personal" }).click();
  await expect(bob.getByText("Leak check")).toBeVisible();
  // read-only: he may look and reveal, but the screen offers nothing that changes or manages (the server refuses it too)
  const leak = bob.getByRole("listitem").filter({ hasText: "Leak check" });
  await expect(leak.getByRole("button", { name: "Show" })).toBeVisible();
  await expect(leak.getByRole("button", { name: "Copy the password of Leak check" })).toBeVisible();
  for (const name of ["Edit", "Delete", "Duplicate"]) await expect(leak.getByRole("button", { name })).toHaveCount(0);
  await expect(bob.getByRole("button", { name: "New login" })).toHaveCount(0);
  await expect(bob.getByRole("button", { name: /^Recycle bin/ })).toHaveCount(0);
  await expect(bob.getByRole("button", { name: "Share", exact: true })).toHaveCount(0);

  // owner removes Bob; the vault key is rotated and the owner still reads everything
  await page.getByRole("button", { name: "Remove" }).click();
  await accept(page);
  await expect(page.getByText(/was removed and the vault key was replaced/)).toBeVisible();
  await share.getByRole("button", { name: "Close" }).click();
  await page.getByLabel("Search").fill("Leak");
  await expect(page.getByText("Leak check")).toBeVisible();
  await page.reload();
  await unlockWith(page, OWNER.passphrase);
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
  await expect(page.getByText("Built in", { exact: true })).toHaveCount(3); // Admin, Auditor and Member
  await expect(page.getByLabel(/^Confirm with account password/)).toHaveCount(0); // asked in a popup, only when needed
  await page.getByRole("button", { name: "New role" }).click();
  await page.getByLabel("Role name").fill("Log reader");
  for (const key of ["logs.menu.view", "logs.read", "audit.read"]) await page.getByRole("checkbox", { name: new RegExp("^" + key.replaceAll(".", "\\.") + " ") }).check();
  await expect(page.getByText("3 selected.")).toBeVisible();
  await page.getByRole("button", { name: "Save role" }).click();
  // the first change asks for the password: a wrong one keeps the popup open with the reason
  const pw = appDialog(page);
  await expect(pw).toBeVisible();
  await pw.locator('input[type="password"]').fill("not my password at all");
  await pw.locator('button[type="submit"]').click();
  await expect(pw.getByRole("alert")).toHaveText("That is not your account password.");
  await passwordIfAsked(page, page.getByText('Created the role "Log reader".'));

  // a role cannot carry access to vault contents: those permissions are not even offered
  await page.getByRole("button", { name: "Edit Log reader" }).click();
  await expect(page.getByLabel(/^item\.read/)).toHaveCount(0);
  await page.getByRole("button", { name: "Cancel" }).click();

  // give it to Bob, in his panel in Users; his menu gains Audit the next time the app asks, and the page works
  await expect(page.getByRole("button", { name: /^Change roles of/ })).toHaveCount(0);
  await expect(page.getByRole("table", { name: "Roles" }).getByRole("row", { name: "Log reader" })).toBeVisible();
  await go(page, "/access/users");
  await page.getByRole("region", { name: "Users" }).getByRole("button", { name: `Open ${BOB.email}` }).click();
  const bobPanel = page.getByRole("dialog", { name: BOB.email });
  await bobPanel.getByRole("button", { name: "Roles", exact: true }).click(); // a dropdown with checkboxes, for many roles
  await bobPanel.getByRole("option", { name: /^Log reader/ }).click();
  await bobPanel.getByRole("button", { name: "Roles", exact: true }).click();
  await bobPanel.getByRole("button", { name: "Save roles" }).click();
  await accept(page); // "are you sure?" (confirmed moments ago: no password this time)
  await expect(page.getByText("Updated the roles of bob@example.com.")).toBeVisible();
  await bobPanel.getByRole("button", { name: "Close" }).click();
  await refreshMenu(bob);
  await menu(bob).getByRole("link", { name: "Audit", exact: true }).click();
  await expect(bob.getByRole("heading", { name: "Audit log" })).toBeVisible();
  await expect(menu(bob).getByRole("link", { name: "Roles", exact: true })).toHaveCount(0); // role.read is not in the role

  // Bob's panel in Users explains it, and a rule of his own (a deny) beats the role
  await go(page, "/access/users");
  await page.getByRole("region", { name: "Users" }).getByRole("button", { name: `Open ${BOB.email}` }).click();
  const panel = page.getByRole("dialog", { name: BOB.email });
  const permissions = panel.getByRole("region", { name: "Permissions" });
  await permissions.getByLabel("Permission to check").selectOption("audit.read");
  await permissions.getByRole("button", { name: "Check" }).click();
  await expect(permissions.getByRole("status")).toContainText("Allowed through the Log reader role.");
  await permissions.getByRole("button", { name: "Add a rule" }).click();
  const rule = permissions.getByRole("form", { name: "Add a rule" });
  await rule.getByRole("button", { name: "Permissions", exact: true }).click();
  await rule.getByPlaceholder("Search permissions").fill("audit.read");
  await rule.getByRole("option", { name: /audit\.read/ }).click();
  await rule.getByRole("button", { name: "Permissions", exact: true }).click();
  await rule.getByLabel("Deny (always wins)").check();
  await rule.getByRole("button", { name: "Add rule" }).click();
  await answer(page, OWNER.password);
  await expect(permissions.getByRole("list", { name: "Extra rules" })).toContainText("audit.read");
  await permissions.getByRole("button", { name: "Check" }).click();
  await expect(permissions.getByRole("status")).toContainText("Denied by a rule of their own.");
  await permissions.getByRole("button", { name: "Remove the rule for audit.read" }).click();
  await answer(page, OWNER.password);
  await expect(permissions.getByText("None.")).toBeVisible();
  await panel.getByRole("button", { name: "Close" }).click();
  // the old Access page now leads here
  const old = await page.request.get("/access", { maxRedirects: 0 });
  expect(old.headers()["location"]).toMatch(/\/access\/users$/);
  await go(page, "/access/roles");

  // delete the role: it disappears from his menu again, and the page he is on sends him somewhere he may go
  await page.getByRole("button", { name: "Delete role Log reader" }).click();
  await accept(page);
  await expect(page.getByText('Deleted the role "Log reader".')).toBeVisible();
  await refreshMenu(bob);
  await expect(menu(bob).getByRole("link", { name: "Audit", exact: true })).toHaveCount(0);
  await expect(bob).toHaveURL(/\/(dashboard|vault)$/);
});

test("Administration → Users: see people, suspend and reactivate Bob, invite someone", async ({ page, browser }) => {
  await signIn(page, OWNER);
  await go(page, "/access/users");
  const users = page.getByRole("region", { name: "Users" });
  await expect(users.getByRole("button", { name: `Open ${BOB.email}` })).toBeVisible();
  await users.getByRole("button", { name: `Open ${BOB.email}` }).click();
  const panel = page.getByRole("dialog", { name: BOB.email });
  await expect(panel.getByText("Nobody can reset another person's password")).toBeVisible();

  // suspend: Bob is told why, but only after his password is right
  await panel.getByRole("button", { name: "Suspend" }).click();
  await answer(page, OWNER.password);
  await expect(page.getByText(`${BOB.email} was suspended.`)).toBeVisible();
  const bob = await newPage(browser);
  clearRateLimits();
  await bob.goto("/login");
  await field(bob, "Email").fill(BOB.email);
  await field(bob, "Account password").fill(BOB.password);
  await bob.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(bob.getByText(/^Your account is suspended/)).toBeVisible();

  await page.getByRole("dialog", { name: BOB.email }).getByRole("button", { name: "Reactivate" }).click();
  await answer(page, OWNER.password);
  await expect(page.getByText(`${BOB.email} can sign in again.`)).toBeVisible();
  await signIn(bob, BOB);
  await page.getByRole("dialog", { name: BOB.email }).getByRole("button", { name: "Close" }).click();

  // add someone by invitation: the link is shown once, and the invitation is listed until used
  await page.getByRole("button", { name: "Add user" }).click();
  const add = page.getByRole("dialog", { name: "Add user" });
  await add.getByLabel(/^Email/).fill("carol@example.com");
  await toReview(add);
  await add.getByRole("button", { name: "Create invitation" }).click();
  await expect(page.getByText(/register\?token=/)).toBeVisible();
  await expect(page.getByRole("region", { name: "Open invitations" })).toContainText("carol@example.com");
  await page.getByRole("button", { name: "Cancel the invitation of carol@example.com" }).click();
  await accept(page);
  await expect(page.getByRole("region", { name: "Open invitations" })).toHaveCount(0);

  // signing Bob out: his open window finds out at his next click, and is told why instead of nothing
  await page.getByRole("button", { name: `Actions for ${BOB.email}` }).click();
  await page.getByRole("menuitem", { name: "Sign out everywhere" }).click();
  await answer(page, OWNER.password);
  await expect(page.getByText(`${BOB.email} was signed out everywhere.`)).toBeVisible();
  await bob.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Shared with me" }).click(); // a page that asks the server
  await expect(bob.getByText("An administrator signed you out. Sign in again to continue.")).toBeVisible();
  await expect(bob.getByRole("button", { name: "Sign in", exact: true })).toBeVisible();

  // creating accounts is off by default: the dialog says so, and an owner turns it on right there
  await page.getByRole("button", { name: "Add user" }).click();
  const add2 = page.getByRole("dialog", { name: "Add user" });
  await expect(add2.getByText("Turned off for your organization.")).toHaveCount(2); // temporary password and activation link
  await add2.getByRole("button", { name: "Turn on" }).first().click();
  await answer(page, OWNER.password);
  await expect(add2.getByText("Turned off for your organization.")).toHaveCount(0);
  await add2.getByLabel(/^Email/).fill("dave@example.com");
  await add2.getByRole("radio", { name: /Send an activation link/ }).check();
  await toReview(add2);
  await add2.getByRole("button", { name: "Create user and link" }).click();
  await expect(page.getByText(/Send this activation link to/)).toBeVisible();
  // someone who never joined can be removed straight away
  await page.getByRole("region", { name: "Users" }).getByRole("button", { name: "Open dave@example.com" }).click();
  const dave = page.getByRole("dialog", { name: "dave@example.com" });
  await expect(dave.getByText("They have not set their password yet")).toBeVisible();
  await dave.getByRole("button", { name: "Remove user" }).click();
  await answer(page, "dave@example.com");
  await answer(page, OWNER.password);
  await expect(page.getByText("dave@example.com was removed.")).toBeVisible();

  // or set a temporary password, the way cloud consoles create users: it is shown once, and Erin must choose her own
  await page.getByRole("button", { name: "Add user" }).click();
  const add3 = page.getByRole("dialog", { name: "Add user" });
  await add3.getByLabel(/^Email/).fill("erin@example.com");
  await expect(add3.getByRole("radio", { name: /Set a temporary password/ })).toBeChecked();
  await expect(add3.getByRole("checkbox", { name: /User must create a new password at next sign-in/ })).toBeChecked();
  // step 2: roles on top of Member, which everyone has
  await add3.getByRole("button", { name: "Next" }).click();
  await expect(add3.getByRole("heading", { name: "What erin@example.com can do" })).toBeVisible();
  await expect(add3.getByRole("checkbox", { name: "Member" })).toBeDisabled();
  await add3.getByRole("checkbox", { name: /^Auditor/ }).check();
  // step 3: review; giving a role needs your password
  await add3.getByRole("button", { name: "Next" }).click();
  await expect(add3.getByRole("list", { name: "Review" }).or(add3.getByLabel("Review"))).toContainText("Member, Auditor");
  await add3.getByRole("button", { name: "Create user" }).click();
  const created = page.getByRole("dialog", { name: "User created" });
  await passwordIfAsked(page, created);
  await expect(created.getByLabel("Sign-in details")).toContainText("Member, Auditor");
  await expect(created.getByLabel("Temporary password", { exact: true })).toHaveText("•".repeat(16));
  await created.getByRole("button", { name: "Show password" }).click();
  const temporary = (await created.getByLabel("Temporary password", { exact: true }).innerText()).trim();
  expect(temporary).toHaveLength(16);
  await expect(created.getByText("They choose a new password")).toBeVisible();
  await created.getByRole("button", { name: "Done" }).click();
  await page.getByRole("region", { name: "Users" }).getByRole("button", { name: "Open erin@example.com" }).click();
  await expect(page.getByRole("dialog", { name: "erin@example.com" }).getByText(/temporary password works until/)).toBeVisible();
  await expect(page.getByRole("region", { name: "Users" }).getByRole("row", { name: /erin@example\.com/ })).toContainText("Auditor");
  await page.getByRole("dialog", { name: "erin@example.com" }).getByRole("button", { name: "Close" }).click();

  const erin = await newPage(browser);
  await erin.goto("/login");
  await field(erin, "Email").fill("erin@example.com");
  await field(erin, "Account password").fill(temporary);
  await erin.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(erin.getByRole("heading", { name: "Choose your own password" })).toBeVisible();
  // the rules tick off while typing, and the temporary password itself is refused
  await field(erin, "New account password").fill(temporary);
  await field(erin, "Confirm new account password").fill(temporary);
  await erin.getByRole("button", { name: "Set password and continue" }).click();
  await expect(erin.getByText("Choose a password different from the temporary one.")).toBeVisible();
  await field(erin, "New account password").fill("short");
  await expect(erin.getByRole("list", { name: "Password rules" }).getByText(/At least 12 characters/)).toContainText("not met yet");
  await field(erin, "New account password").fill("erin own password 2026");
  await field(erin, "Confirm new account password").fill("erin own password 2026");
  await erin.getByRole("button", { name: "Set password and continue" }).click();
  await expect(erin.getByText("Save your Recovery Key")).toBeVisible();
  await erin.getByLabel("I have stored it somewhere safe").check();
  await erin.getByRole("button", { name: "Continue" }).click();
  await expectVault(erin); // signed in with her own password; her keys were made in her browser
});

test("a folder and a single item can be shared with Bob, who sees only those, and access can be taken back", async ({ page, browser }) => {
  await signIn(page, OWNER);

  // a folder with one login in it
  await page.getByRole("button", { name: "New folder", exact: true }).click();
  await page.getByLabel("New folder name").fill("Team docs");
  await page.getByLabel("New folder name").press("Enter");
  await page.getByRole("button", { name: "Team docs", exact: true }).click();
  await page.getByRole("button", { name: "New login" }).click();
  await field(page, "Title").fill("Wiki login");
  await field(page, "Password").fill("WIKI-SECRET-1");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText("Wiki login")).toBeVisible();

  // share the folder read-only, after checking Bob's fingerprint
  await page.getByRole("button", { name: "Team docs", exact: true }).hover();
  await page.getByRole("button", { name: "Actions for folder Team docs" }).click();
  await page.getByRole("menuitem", { name: "Share folder" }).click();
  const folderShare = page.getByRole("dialog", { name: 'Share folder "Team docs"' });
  await folderShare.getByLabel("Colleague's email").fill(BOB.email);
  await folderShare.getByRole("button", { name: "Find", exact: true }).click();
  await expect(folderShare.getByText("Check this fingerprint")).toBeVisible();
  await folderShare.getByRole("button", { name: "It matches, share" }).click();
  await expect(folderShare.getByText(`Shared with ${BOB.email}.`)).toBeVisible();
  await folderShare.getByRole("button", { name: "Close" }).click();
  await expect(page.getByRole("button", { name: "Team docs", exact: true })).toContainText("Shared");

  // share one item at the vault root, read and edit
  await page.getByRole("button", { name: /^All items/ }).click();
  await rowAction(page, "Leak check", "Share item");
  const itemShare = page.getByRole("dialog", { name: 'Share item "Leak check"' });
  await itemShare.getByLabel("Colleague's email").fill(BOB.email);
  await itemShare.getByRole("button", { name: "Find", exact: true }).click();
  await itemShare.getByLabel("Access level").selectOption("edit");
  await itemShare.getByRole("button", { name: "It matches, share" }).click();
  await expect(itemShare.getByText(`Shared with ${BOB.email}.`)).toBeVisible();
  await itemShare.getByRole("button", { name: "Close" }).click();

  // Bob opens them with his own key, and sees nothing else of the owner's vault
  const bob = await newPage(browser);
  await signIn(bob, BOB);
  await go(bob, "/sharing");
  const folder = bob.getByRole("region", { name: "Shared folder Team docs" });
  const item = bob.getByRole("region", { name: "Shared item Leak check" });
  await expect(folder.getByText("Wiki login")).toBeVisible();
  await expect(folder.getByRole("button", { name: "Edit Wiki login" })).toHaveCount(0); // read only
  await expect(bob.getByText("Router")).toHaveCount(0);
  await folder.getByRole("button", { name: "View Wiki login" }).click();
  await bob.getByRole("button", { name: "Reveal Password" }).click();
  await expect(bob.getByText("WIKI-SECRET-1")).toBeVisible();
  await bob.getByRole("button", { name: "Close" }).click();

  // read and edit: Bob changes the shared item, and the owner sees it
  await item.getByRole("button", { name: "Edit Leak check" }).click();
  await field(bob, "Title").fill("Leak check (edited by Bob)");
  await bob.getByRole("button", { name: "Save" }).click();
  await expect(bob.getByRole("region", { name: "Shared item Leak check (edited by Bob)" })).toBeVisible();
  await page.reload();
  await unlockWith(page, OWNER.passphrase);
  await expect(page.getByText("Leak check (edited by Bob)")).toBeVisible();

  // the owner sees what is shared, removes Bob from the item (its key is replaced) and stops sharing the folder
  await go(page, "/sharing/by-me");
  await page.getByRole("button", { name: "Manage sharing of Leak check (edited by Bob)" }).click();
  await page.getByRole("button", { name: `Remove ${BOB.email}` }).click();
  await accept(page);
  await expect(page.getByText(/was removed; the item is no longer shared/)).toBeVisible();
  await page.getByRole("dialog").getByRole("button", { name: "Close" }).click();
  await page.getByRole("button", { name: "Manage sharing of Team docs" }).click();
  await page.getByRole("button", { name: "Stop sharing" }).click();
  await accept(page);
  await expect(page.getByText("You have not shared anything yet.")).toBeVisible();

  await bob.reload();
  await unlockWith(bob, BOB.passphrase);
  await go(bob, "/sharing");
  await expect(bob.getByText("Nothing is shared with you yet.")).toBeVisible();
});

test("an attachment is encrypted in the browser, downloads back intact, and can be deleted", async ({ page }) => {
  await signIn(page, OWNER);
  await page.getByRole("listitem").filter({ hasText: "Leak check" }).getByRole("button", { name: "Edit", exact: true }).click();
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

  await page.getByRole("listitem").filter({ hasText: "secret.txt" }).getByRole("button", { name: "Delete" }).click();
  await accept(page);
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

  // someone else's row offers no registration: only they can, on their own device
  await go(page, "/access/users");
  const people = page.getByRole("region", { name: "Users" });
  await people.getByRole("button", { name: `Open ${BOB.email}` }).click();
  const theirs = page.getByRole("dialog", { name: BOB.email });
  await expect(theirs.getByText("Their sign-in")).toBeVisible();
  await expect(theirs.getByRole("button", { name: "Register a passkey" })).toHaveCount(0);
  await theirs.getByRole("button", { name: "Close" }).click();

  // your own row is where you register yours
  await people.getByRole("button", { name: `Open ${OWNER.email}` }).click();
  const mine = page.getByRole("dialog", { name: OWNER.email });
  await expect(mine.getByText("Your sign-in")).toBeVisible();
  await mine.getByRole("button", { name: "Register a passkey" }).click();
  const reg = page.getByRole("dialog", { name: "Register a passkey" });
  await reg.getByLabel(/^Passkey name/).fill("Test laptop");
  await reg.getByRole("button", { name: "Register passkey" }).click();
  await passwordIfAsked(page, page.getByText(/Registered "Test laptop"/));
  await expect(mine.getByRole("list", { name: "Your passkeys" }).getByText("Test laptop")).toBeVisible();
  await mine.getByRole("button", { name: "Close" }).click();

  // from now on the password alone is not enough
  await signOut2(page);
  clearRateLimits();
  await page.goto("/login");
  await field(page, "Email").fill(OWNER.email);
  await field(page, "Account password").fill(OWNER.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("button", { name: "Use a passkey" })).toBeVisible();
  await page.getByRole("button", { name: "Use a passkey" }).click();
  await expectVault(page); // one password: signing in also unlocks

  // removing it (in Your account) restores password-only sign-in
  await go(page, "/account");
  await page.getByRole("button", { name: "Remove passkey Test laptop" }).click();
  await answer(page, OWNER.password);
  await expect(page.getByText(/^None yet\./)).toBeVisible();
  await go(page, "/vault");
  await page.getByRole("button", { name: /^Notifications/ }).click();
  await expect(page.getByRole("dialog", { name: "Notifications" }).getByText("A passkey was removed")).toBeVisible();
});

test("a passkey with PRF signs in without the account password and unlocks the vault", async ({ page }) => {
  await signIn(page, OWNER);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", ctap2Version: "ctap2_1", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, hasPrf: true, automaticPresenceSimulation: true },
  });

  await go(page, "/account");
  await page.getByRole("button", { name: "Register a passkey" }).click();
  const reg = page.getByRole("dialog", { name: "Register a passkey" });
  await reg.getByLabel(/^Passkey name/).fill("Sign-in key");
  await reg.getByLabel(/^Also sign in and unlock my vault/).check();
  await reg.getByRole("button", { name: "Register passkey" }).click();
  await passwordIfAsked(page, page.getByText(/can sign you in and unlock your vault/));
  await expect(page.getByRole("list", { name: "Your passkeys" }).getByRole("listitem").filter({ hasText: "Sign-in key" }).getByText("signs in", { exact: true })).toBeVisible();

  // no password typed: the passkey proves identity and its PRF output opens the vault
  await signOut2(page);
  await page.goto("/login");
  await field(page, "Email").fill(OWNER.email);
  await page.getByRole("button", { name: "Sign in with a passkey" }).click();
  await expectVault(page);
  await page.getByLabel("Search").fill("Leak");
  await expect(page.getByText("Leak check")).toBeVisible(); // decrypted, so the Account Key really came from the passkey

  // removing it takes the shortcut away
  await go(page, "/account");
  await page.getByRole("button", { name: "Remove passkey Sign-in key" }).click();
  await answer(page, OWNER.password);
  await expect(page.getByText(/^None yet\./)).toBeVisible();
});

test("recovery escrow: opt-in, an administrator issues a new Recovery Key, and the member picks their own password", async ({ page, browser }) => {
  await signIn(page, OWNER);
  await go(page, "/settings");
  await settingsTab(page, "Organization");
  const escrow = page.locator("section").filter({ has: page.getByRole("heading", { name: "Organization recovery escrow" }) });
  await expect(escrow.getByText(/Escrow is off/)).toBeVisible();
  await escrow.getByRole("button", { name: "Enable escrow" }).click();
  const shown = escrow.getByRole("alert").filter({ hasText: "Escrow Key (shown once)" });
  await passwordIfAsked(page, shown);
  const escrowKey = (await shown.locator("code").innerText()).trim();
  await shown.getByRole("button", { name: "I stored it" }).click();
  await expect(escrow.getByText(/Escrow is on/)).toBeVisible();

  // Bob chooses to join; nobody can do it for him
  const bob = await newPage(browser);
  await signIn(bob, BOB);
  await go(bob, "/account");
  const bobEscrow = bob.getByRole("listitem").filter({ has: bob.getByText("Recovery escrow", { exact: true }) });
  await expect(bobEscrow.getByText(/^Not joined\./)).toBeVisible();
  await bobEscrow.getByRole("button", { name: "Join", exact: true }).click();
  await accept(bob);
  await expect(bobEscrow.getByText(/^Joined\./)).toBeVisible();

  // the owner lists enrolled members, opens Bob's copy with the offline key and issues a Recovery Key
  await escrow.getByRole("button", { name: "Show enrolled members" }).click();
  await passwordIfAsked(page, escrow.getByLabel("Member"));
  await escrow.getByLabel("Member").selectOption({ label: BOB.email });
  await escrow.getByLabel("Escrow Key", { exact: true }).fill(escrowKey);
  await escrow.getByRole("button", { name: "Issue a new Recovery Key" }).click();
  const issued = escrow.getByRole("alert").filter({ hasText: "New Recovery Key for the member" });
  await passwordIfAsked(page, issued);
  const bobsKey = (await issued.locator("code").innerText()).trim();
  await issued.getByRole("button", { name: "I stored it" }).click();

  // Bob uses it on the normal recovery page and keeps all of his data
  const fresh = await newPage(browser);
  await fresh.goto("/recover");
  await field(fresh, "Email").fill(BOB.email);
  await field(fresh, "Recovery Key").fill(bobsKey);
  BOB.password = "bob recovered password 1";
  BOB.passphrase = "bob recovered password 1";
  await chooseSecrets(fresh, BOB, "New ");
  await fresh.getByRole("button", { name: "Reset password" }).click();
  await expect(fresh.getByText("Password reset")).toBeVisible();
  await signIn(fresh, BOB);
  await fresh.getByRole("button", { name: /^Notifications/ }).click();
  await expect(fresh.getByRole("dialog", { name: "Notifications" }).getByText("An administrator issued a new Recovery Key for your account")).toBeVisible();

  // turning escrow off deletes every copy
  await escrow.getByRole("button", { name: "Disable escrow and delete all copies" }).click();
  await accept(page); // always "are you sure?", with the password when due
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
  // older events are on later pages (the log shows the newest first); the page is in the address
  await expect(page.getByRole("button", { name: "Load older" })).toHaveCount(0);
  const pages = page.getByRole("navigation", { name: "Pages" });
  await expect(pages).toContainText(/Showing 1–50 of \d/);
  for (let i = 0; i < 8 && !(await page.getByText("sharing.revoke").first().isVisible()); i++) {
    await pages.getByRole("button", { name: "Next page" }).click();
    await expect(pages).toContainText(`Showing ${(i + 1) * 50 + 1}–`); // wait for that page before looking at it
  }
  await expect(page.getByText("sharing.revoke").first()).toBeVisible();
  await expect(page).toHaveURL(/page=\d/);
  await pages.getByRole("button", { name: "First page" }).click();
  await expect(pages.getByRole("button", { name: "Page 1" })).toHaveAttribute("aria-current", "page");
  await page.getByRole("button", { name: "Verify integrity" }).click();
  await expect(page.getByText("The audit chain is intact.")).toBeVisible();

  // retention lives in Settings → Data retention (the audit page only shows the log): it needs the account password,
  // enforces the minimum, and keeps the chain verifiable
  await expect(page.getByLabel(/^Keep events for/)).toHaveCount(0);
  await go(page, "/settings");
  await settingsTab(page, "Data retention");
  const retention = page.locator("form").filter({ has: page.getByLabel(/^Keep events for/) });
  await retention.getByRole("button", { name: "Show settings" }).click();
  await passwordIfAsked(page, page.getByText(/Keeping everything\./));
  await retention.getByLabel(/^Keep events for/).fill("30");
  await retention.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("Events older than 30 days will be removed.")).toBeVisible();
  await retention.getByRole("button", { name: "Purge now" }).click();
  await accept(page);
  await expect(page.getByText(/old events removed/)).toBeVisible();
  await go(page, "/audit");
  await page.getByRole("button", { name: "Verify integrity" }).click();
  await expect(page.getByText("The audit chain is intact.")).toBeVisible();

  await go(page, "/dashboard");
  await expect(page.getByRole("heading", { name: "Items changed" })).toBeVisible();
  await expect(page.getByText("Health score")).toBeVisible();
  await page.getByRole("tab", { name: "7 days" }).click();
  await expect(page.getByText(/in the last 7 days/).first()).toBeVisible();
});

async function signOut2(page: Page) {
  await go(page, "/vault");
  await signOut(page);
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

/** A tiny real PNG, as a browser canvas would make it (the server reads its header). */
function png(width = 32, height = 32): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(Buffer.alloc(height * (1 + width * 4)))), chunk("IEND", Buffer.alloc(0))]);
}

test("the recycle bin stays calm, and asks where to restore when the folder is gone too", async ({ page }) => {
  await signIn(page, OWNER);
  await go(page, "/vault");
  await page.getByRole("button", { name: "New folder", exact: true }).click();
  await page.getByLabel("New folder name").fill("Old project");
  await page.getByLabel("New folder name").press("Enter");
  await page.getByRole("button", { name: "Old project", exact: true }).click();
  await page.getByRole("button", { name: "New login" }).click();
  await field(page, "Title").fill("Project key");
  // Generate lines up with the password field, whatever is written under it
  const input = await field(page, "Password").boundingBox();
  const generate = await page.getByRole("button", { name: "Generate" }).first().boundingBox();
  expect(Math.abs(input!.y - generate!.y)).toBeLessThanOrEqual(1);
  expect(Math.abs(input!.height - generate!.height)).toBeLessThanOrEqual(1);
  await field(page, "Password").fill("PROJECT-KEY-1");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText("Project key").first()).toBeVisible();

  // the key first, then its now-empty folder
  await rowAction(page, "Project key", "Move to recycle bin");
  await accept(page);
  await page.getByRole("button", { name: "Old project", exact: true }).hover();
  await page.getByRole("button", { name: "Actions for folder Old project" }).click();
  await page.getByRole("menuitem", { name: "Move to recycle bin" }).click();
  await passwordIfAsked(page);
  await expect(page.getByRole("button", { name: "Old project", exact: true })).toHaveCount(0);

  // the bin is red even when it is not open, so it is easy to find at the foot of the folders
  const bin = page.getByRole("button", { name: /^Recycle bin/ });
  await expect(bin).toHaveClass(/text-danger/);
  await openBin(page);
  await expect(bin).toHaveAttribute("aria-current", "true");
  await expect(bin).toHaveClass(/text-danger/);

  await page.getByRole("listitem").filter({ hasText: "Project key" }).getByRole("button", { name: "Restore" }).click();
  const to = page.getByRole("dialog", { name: "Restore to…" });
  await expect(to.getByRole("radio", { name: /restore that folder too/ })).toBeChecked();
  await expect(to.getByRole("radio", { name: /^Restore to All items/ })).toBeVisible();
  await expect(to.getByText(/Top level/)).toHaveCount(0);
  await to.getByRole("button", { name: "Restore" }).click();
  await expect(page.getByText('Restored "Project key" to Old project.')).toBeVisible();
  await expect(page.getByRole("button", { name: "Old project", exact: true })).toBeVisible();
});

test("the dashboard shows administrators the organization, and members only their own", async ({ page, browser }) => {
  await signIn(page, OWNER);
  await go(page, "/dashboard");
  await page.getByRole("tab", { name: "Organization" }).click();
  await expect(page.getByRole("region", { name: "People", exact: true })).toContainText("Online now");
  await expect(page.getByRole("heading", { name: /Two-step verification/ })).toBeVisible();
  await expect(page.getByRole("heading", { name: "People per role" })).toBeVisible();
  await page.getByRole("tab", { name: "Your vaults" }).click();
  await expect(page.getByText("Health score")).toBeVisible();

  const bob = await newPage(browser);
  await signIn(bob, BOB);
  await go(bob, "/dashboard");
  await expect(bob.getByText("Health score")).toBeVisible();
  await expect(bob.getByRole("tab", { name: "Organization" })).toHaveCount(0);
});

test("the audit log filters, sorts and downloads what it shows", async ({ page }) => {
  await signIn(page, OWNER);
  await go(page, "/audit");
  const filters = page.getByRole("region", { name: "Filters" });
  const events = page.getByRole("region", { name: "Events" });
  await filters.getByLabel("Result").selectOption("failure");
  await expect(page).toHaveURL(/outcome=failure/);
  await expect(events.getByText("Failure", { exact: true }).first()).toBeVisible();
  await expect(events.getByText("Success", { exact: true })).toHaveCount(0);
  expect(await filters.getByRole("link", { name: /Download CSV/ }).getAttribute("href")).toContain("outcome=failure");
  await filters.getByRole("button", { name: /^Sort:/ }).click();
  await expect(page).toHaveURL(/order=asc/);
  await expect(filters.getByRole("button", { name: /^Sort:/ })).toHaveText("Oldest first");
  await filters.getByRole("button", { name: "Clear filters" }).click();
  await expect(page).toHaveURL(/\/audit$/);
  await filters.getByLabel("What").selectOption({ label: "People" });
  await expect(page).toHaveURL(/category=people/);
  await expect(events.locator("code").filter({ hasNotText: /^member\./ })).toHaveCount(0);
});

test("organization icons: an admin adds one, a vault uses it, and deleting it falls back to the letter", async ({ page }) => {
  await signIn(page, OWNER);
  await go(page, "/settings");
  await settingsTab(page, "Icons");
  await page.getByLabel("Picture for a new icon").setInputFiles({ name: "logo.png", mimeType: "image/png", buffer: png() });
  await answer(page, "Acme logo");
  await expect(page.getByRole("list", { name: "Organization icons" })).toContainText("Acme logo");

  await go(page, "/vaults");
  const cards = page.getByRole("table", { name: "Your vaults and the vaults shared with you" });
  await page.getByRole("button", { name: "Actions for Personal" }).click();
  await page.getByRole("menuitem", { name: "Edit name, colour and icon" }).click();
  const details = page.getByRole("dialog", { name: "Vault details" });
  await details.getByRole("button", { name: "Choose an icon" }).click();
  const picker = page.getByRole("dialog", { name: "Choose an icon" });
  await picker.getByRole("tab", { name: "Organization" }).click();
  await picker.getByRole("button", { name: "Acme logo" }).click();
  await details.getByRole("button", { name: "Save" }).click();
  await expect(cards.locator('img[src*="/api/v1/icons/"]')).toHaveCount(1);

  await go(page, "/settings");
  await settingsTab(page, "Icons");
  await page.getByRole("button", { name: "Delete the icon Acme logo" }).click();
  await accept(page);
  await expect(page.getByText('Deleted the icon "Acme logo".')).toBeVisible();
  await go(page, "/vaults");
  await expect(cards.locator('img[src*="/api/v1/icons/"]')).toHaveCount(0);
});

test("the generator can use every character at most once", async ({ page }) => {
  await signIn(page, OWNER);
  await go(page, "/generator");
  for (const name of [/^Uppercase/, /^Lowercase/, /^Symbols/]) await page.getByRole("checkbox", { name }).uncheck();
  await page.getByRole("checkbox", { name: /^No repeats/ }).check();
  await expect(page.getByLabel("Length")).toHaveAttribute("max", "10");
  const secret = (await page.getByRole("status", { name: "Generated secret" }).innerText()).trim();
  expect(secret).toMatch(/^\d+$/);
  expect(new Set(secret).size).toBe(secret.length);
});

test("templates: the generator is its own choice, and templates go out to a file and come back", async ({ page }) => {
  await signIn(page, OWNER);
  await go(page, "/templates");
  await page.getByRole("button", { name: "New template in My templates" }).click();
  await page.getByLabel("Template name").fill("API token");
  await page.getByLabel("Label of field 1").fill("Token");
  await page.getByRole("checkbox", { name: "Hidden by default (field 1)" }).check();
  const editor = page.getByRole("region", { name: "Template editor" });
  // hidden, but no generator unless asked for
  await page.getByRole("tab", { name: "Preview" }).click();
  await expect(editor.getByRole("button", { name: "Show Token" })).toBeVisible();
  await expect(editor.getByRole("button", { name: "Generator options for Token" })).toHaveCount(0);
  await page.getByRole("tab", { name: "Fields" }).click();
  await page.getByRole("checkbox", { name: "Password generator (field 1)" }).check();
  await page.getByRole("tab", { name: "Preview" }).click();
  await expect(editor.getByRole("button", { name: "Generator options for Token" })).toBeVisible();
  await page.getByRole("tab", { name: "Fields" }).click();
  await page.getByRole("button", { name: "Create template" }).click();
  await expect(page.getByText('Saved "API token".')).toBeVisible();

  // out to a file, and back in as a copy
  await page.getByRole("button", { name: "Export", exact: true }).click();
  const download = page.waitForEvent("download");
  await page.getByRole("dialog", { name: "Export templates" }).getByRole("button", { name: "Download file" }).click();
  const file = await download;
  expect(file.suggestedFilename()).toBe("my-templates.json");
  const body = await (await import("node:fs")).promises.readFile((await file.path())!, "utf8");
  expect(JSON.parse(body).templates.map((t: { name: string }) => t.name)).toContain("API token");

  await page.getByRole("button", { name: "Import", exact: true }).click();
  const imp = page.getByRole("dialog", { name: "Import templates" });
  await imp.locator('input[type="file"]').setInputFiles({ name: "my-templates.json", mimeType: "application/json", buffer: Buffer.from(body) });
  await expect(imp.getByRole("list", { name: "Templates in the file" })).toContainText('as "API token (2)"');
  await imp.getByRole("button", { name: /^Import \d+ templates?$/ }).click();
  await expect(page.getByText(/Imported \d+ templates? into your templates\./)).toBeVisible();
  await expect(page.getByRole("navigation", { name: "Template libraries" })).toContainText("API token (2)");
});

test("sharing by rules: what matches is shared, and Sync shares what matches later", async ({ page, browser }) => {
  await signIn(page, OWNER);
  await go(page, "/vault");
  const tagged = async (title: string) => {
    await page.getByRole("button", { name: /^All items/ }).click();
    await page.getByRole("button", { name: "New login" }).click();
    await field(page, "Title").fill(title);
    await page.getByPlaceholder("Type a tag and press Enter").fill("rule-demo");
    await page.getByPlaceholder("Type a tag and press Enter").press("Enter");
    await page.getByRole("button", { name: "Save" }).click();
    await expect(page.getByText(title).first()).toBeVisible();
  };
  await tagged("Rule demo one");

  await go(page, "/sharing/by-me");
  await expect(page.getByRole("tab", { name: "Shared by rules" })).toHaveCount(0); // one list, no tabs
  await page.getByRole("button", { name: "New share" }).click();
  await page.getByRole("menuitem", { name: /^Share by rule/ }).click();
  const editor = page.getByRole("dialog", { name: "New sharing rule" });
  await editor.getByLabel("Name").fill("Demo for Bob");
  await editor.getByLabel("Value of condition 1").fill("rule-demo");
  await expect(editor.getByText("1 item matches now.")).toBeVisible();
  await editor.getByLabel("Colleague's email").fill(BOB.email);
  await editor.getByRole("button", { name: "Find", exact: true }).click();
  await editor.getByRole("button", { name: "It matches, add" }).click();
  await editor.getByRole("button", { name: "Save and share now" }).click();
  const sync = page.getByRole("dialog", { name: 'Sync "Demo for Bob"' });
  await sync.getByRole("button", { name: "Share 1 item" }).click();
  await expect(page.getByText("Shared 1 item.")).toBeVisible();
  const rule = page.getByRole("listitem", { name: "Demo for Bob" });
  await expect(rule).toContainText("1 item shared");

  // a new matching item is shared at the next sync
  await go(page, "/vault");
  await tagged("Rule demo two");
  await go(page, "/sharing/by-me");
  await page.getByRole("button", { name: "Sync Demo for Bob" }).click();
  await expect(sync.getByRole("region", { name: "To share" })).toContainText("Rule demo two");
  await sync.getByRole("button", { name: "Share 1 item" }).click();
  await expect(rule).toContainText("2 items shared");

  // the same list says which rule shared them, inside the vault the rule belongs to
  const personal = page.getByRole("region", { name: /^Shared from / }).filter({ has: page.getByRole("listitem", { name: "Demo for Bob" }) });
  await expect(personal.getByText("via rule Demo for Bob").first()).toBeVisible();

  const bob = await newPage(browser);
  await signIn(bob, BOB);
  await go(bob, "/sharing");
  await expect(bob.getByText("Rule demo one").first()).toBeVisible();
  await expect(bob.getByText("Rule demo two").first()).toBeVisible();
});

test("settings are a list of sections; the organization's name, look and password length apply everywhere", async ({ page }) => {
  await signIn(page, OWNER);
  // the menu starts icon-only, and remembers being opened out; there is no New item button in it
  const sidebar = page.locator("#sidebar");
  await expect(sidebar).toHaveAttribute("data-rail", "collapsed");
  await expect(sidebar.getByRole("button", { name: "New item", exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "Expand menu" }).click();
  await expect(sidebar).toHaveAttribute("data-rail", "expanded");
  expect(await page.evaluate(() => window.localStorage.getItem("pm.sidebar"))).toBe("expanded");

  await go(page, "/settings");
  await expect(page.getByRole("tablist", { name: "Settings sections" })).toHaveCount(0);
  const nav = page.getByRole("navigation", { name: "Settings sections" });
  for (const name of ["Preferences", "Organization", "Branding and display", "Security", "Data retention", "Icons"]) await expect(nav.getByRole("button", { name, exact: true })).toBeVisible();
  // search looks through every section
  const search = page.getByPlaceholder("Search settings");
  await search.fill("time zone");
  const row = (key: string) => page.locator(`[data-setting="${key}"]`);
  await expect(row("org.timezone")).toBeVisible();
  await expect(row("ui.density")).toHaveCount(0);
  // the time zone is picked from a list, with each zone's offset
  await expect(row("org.timezone").locator('option[value="Asia/Kuala_Lumpur"]')).toHaveText(/Kuala Lumpur \(GMT\+8\)/);
  await search.fill("");

  // the name in the menu and the browser tab, the default theme and the density, for everyone
  const save = async (key: string) => {
    await row(key).getByRole("button", { name: "Save" }).click();
    await passwordIfAsked(page, row(key).getByText("Saved."));
  };
  await settingsTab(page, "Branding and display");
  await row("ui.app_name").getByRole("textbox").fill("Acme Vault");
  await save("ui.app_name");
  await expect(sidebar).toContainText("Acme Vault");
  await expect(page).toHaveTitle("Acme Vault");
  await row("ui.theme").getByRole("combobox").selectOption("dark");
  await save("ui.theme");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await expect(row("ui.density")).toHaveCount(0);
  await expect(row("ui.font")).toHaveCount(0);
  // each person keeps their own theme, font and density in their browser
  await settingsTab(page, "Preferences");
  await page.getByLabel("Density").selectOption("compact");
  await expect(page.locator("html")).toHaveAttribute("data-density", "compact");
  expect(await page.evaluate(() => window.localStorage.getItem("pm.density"))).toBe("compact");
  await page.getByRole("button", { name: "Interface font", exact: true }).click();
  await page.getByRole("option", { name: /^Sora/ }).click();
  await expect(page.locator("html")).toHaveAttribute("data-font", "sora");
  await page.getByRole("button", { name: "Interface font", exact: true }).click();
  await page.getByRole("option", { name: /^Atkinson Hyperlegible/ }).click();
  await page.getByLabel("Density").selectOption("comfortable");
  await page.getByLabel("Theme in this browser").selectOption("light");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await page.getByLabel("Theme in this browser").selectOption("");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");

  // a longer minimum password length shows in the password rules
  await settingsTab(page, "Security");
  await row("security.password_min_length").getByRole("spinbutton").fill("16");
  await save("security.password_min_length");
  await go(page, "/account");
  await page.getByRole("button", { name: "Change password" }).click();
  const change = page.getByRole("dialog", { name: "Change your account password" });
  await change.getByLabel(/^New account password/).fill("short one");
  await expect(change.getByRole("list", { name: "Password rules" })).toContainText("At least 16 characters");
  await page.keyboard.press("Escape");
  await expect(change).toHaveCount(0);

  // back to the defaults for the tests after this one
  await go(page, "/settings");
  for (const [section, keys] of [
    ["Branding and display", ["ui.app_name", "ui.theme"]],
    ["Security", ["security.password_min_length"]],
  ] as const) {
    await settingsTab(page, section);
    for (const key of keys) {
      await row(key).getByRole("button", { name: "Reset to default" }).click();
      await passwordIfAsked(page, row(key).getByText("using the default"));
    }
  }
  await expect(page).toHaveTitle("Open Vault");
  await expect(page.locator("html")).not.toHaveAttribute("data-density", "compact");
});

test("who is online, a copy button that is always there, and a long menu that scrolls", async ({ page }) => {
  await signIn(page, OWNER);
  await go(page, "/access/users");
  const lists = page.getByRole("navigation", { name: "Show" });
  await expect(page.getByRole("tablist", { name: "Show" })).toHaveCount(0);
  await lists.getByRole("button", { name: /^Online/ }).click();
  const users = page.getByRole("region", { name: "Users" });
  await expect(users).toContainText(OWNER.email);
  await expect(users).toContainText("Active now");
  await users.getByRole("button", { name: `Actions for ${OWNER.email}` }).click();
  await expect(page.getByRole("menuitem", { name: "Details" })).toBeVisible();
  await page.keyboard.press("Escape");

  // the Roles page: role cards, no list of people
  await go(page, "/access/roles");
  await expect(page.getByRole("table", { name: "Roles" }).getByRole("row", { name: "Admin" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "People", exact: true })).toHaveCount(0);

  await go(page, "/vault");
  // copying the password needs no hovering first; the details have it too
  const copy = page.getByRole("button", { name: /^Copy the password of / }).first();
  await expect(copy).toBeVisible();
  await expect(copy).toHaveCSS("opacity", "1");
  // username and password side by side, in line with the row's other buttons
  const first = (await copy.getAttribute("aria-label"))!.replace("Copy the password of ", "");
  const row = page.getByRole("listitem").filter({ has: page.getByRole("button", { name: `Copy the password of ${first}`, exact: true }) });
  const user = row.getByRole("button", { name: `Copy the username of ${first}`, exact: true });
  await expect(user).toBeVisible();
  const [a, b, edit] = await Promise.all([user.boundingBox(), copy.boundingBox(), row.getByRole("button", { name: "Edit", exact: true }).boundingBox()]);
  expect(Math.abs(a!.y - b!.y)).toBeLessThanOrEqual(1);
  expect(Math.abs(b!.y + b!.height / 2 - (edit!.y + edit!.height / 2))).toBeLessThanOrEqual(2);
  expect(b!.x).toBeGreaterThan(a!.x);
  const title = (await copy.getAttribute("aria-label"))!.replace("Copy the password of ", "");
  await page.getByText(title, { exact: true }).first().click();
  // the details pane has no copy button beside the title (ADR-015); each field keeps its own
  const details = page.getByRole("region", { name: `Details of ${title}` });
  await expect(details.getByRole("button", { name: "Copy password", exact: true })).toHaveCount(0);
  await expect(details.getByRole("button", { name: /^Copy .* from the details$/ }).first()).toBeVisible();

  // the templates menu stays open while it is scrolled
  await page.getByRole("button", { name: "New item from a template" }).click();
  const menu = page.getByRole("menu");
  await expect(menu).toBeVisible();
  await menu.evaluate((el) => {
    el.scrollTop = 40;
    el.dispatchEvent(new Event("scroll"));
  });
  await page.waitForTimeout(200);
  await expect(menu).toBeVisible();
  await page.keyboard.press("Escape");
});

// Last: it leaves the owner with two-step verification on, so the tests above sign in with the password alone.
test("two-step verification: enable, sign in with a code, backup code works once", async ({ page }) => {
  await signIn(page, OWNER);
  await go(page, "/account");
  await page.getByRole("button", { name: "Set up", exact: true }).click();
  const setup = page.getByRole("dialog", { name: "Authenticator app" });
  await setup.getByRole("button", { name: "Continue" }).click();
  await passwordIfAsked(page, setup.getByRole("button", { name: /Enter a key instead/ }));
  await setup.getByRole("button", { name: /Enter a key instead/ }).click();
  const secret = (await setup.getByLabel("Setup key").innerText()).replace(/\s/g, "");
  await setup.getByLabel("6-digit code").fill(totp(secret));
  await setup.getByRole("button", { name: "Verify and continue" }).click();
  await expect(setup.getByText("Save your backup codes")).toBeVisible();
  const backup = (await setup.getByRole("list", { name: "Backup codes" }).getByRole("listitem").first().innerText()).trim();
  expect(backup).toMatch(/^[0-9a-f]{5}-[0-9a-f]{5}$/);
  await setup.getByLabel("I have saved my backup codes").check();
  await setup.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByText("Two-step verification is on.")).toBeVisible();
  await signOut2(page);

  // password alone is not enough, a wrong code is refused, the right one works
  await page.goto("/login");
  await field(page, "Email").fill(OWNER.email);
  await field(page, "Account password").fill(OWNER.password);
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
  await field(page, "Account password").fill(OWNER.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await field(page, "Verification code").fill(backup);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("alert")).toBeVisible();
});
