import { encodePayload, type ShareRuleDef } from "@pm/crypto";
import { describe, expect, it } from "vitest";
import { parseIconRef } from "./icons";
import type { FolderRow, ItemRow, ScopeInfo, VaultData } from "./items";
import { folderRestorePlan, restorePlan } from "./restore";
import { matchItem, planSync } from "./share-rules";
import { freeName, parseTemplateFile, toTemplateFile } from "./template-file";
import { DEFAULT_LANDING, isLandingPath } from "./landing";
import { isContent, permissionInfo } from "./permission-labels";
import { describe as describeSchedule, fromCron, toCron } from "./backup-schedule";

const wrapped = (kid: string) => encodePayload({ v: 1, alg: "A256GCM", kid, nonce: "n", ct: "c" });
const folder = (id: string, parentId: string | null, name = id): FolderRow => ({ id, parentId, revision: 1, templateId: null, name }) as FolderRow;
const scope = (id: string, scopeType: "FOLDER" | "ITEM", scopeId: string, parentKid = "vk:1", members: ScopeInfo["members"] = []): ScopeInfo => ({ id, scopeType, scopeId, keyVersion: 1, parentWrap: wrapped(parentKid), members });
const vault = (folders: FolderRow[], scopes: ScopeInfo[] = [], items: ItemRow[] = []): VaultData =>
  ({ folders: new Map(folders.map((f) => [f.id, f])), scopes: new Map(scopes.map((s) => [s.scopeId, s])), items: new Map(items.map((i) => [i.id, i])), templates: new Map(), ring: new Map() }) as VaultData;

describe("restore choices", () => {
  it("goes straight back when its folder is there", () => {
    expect(restorePlan({ id: "i", folderId: "a", wrappedDek: wrapped("vk:1") }, [], vault([folder("a", null)]))).toMatchObject({ kind: "direct", folderId: "a" });
    expect(restorePlan({ id: "i", folderId: null, wrappedDek: wrapped("vk:1") }, [], vault([]))).toMatchObject({ kind: "direct", folderId: null, label: "All items" });
  });

  it("offers its folders back from the bin, other folders, or All items (no folder)", () => {
    const plan = restorePlan({ id: "i", folderId: "b", wrappedDek: wrapped("vk:1") }, [{ id: "b", parentId: "a", name: "B" }, { id: "a", parentId: null, name: "A" }], vault([folder("x", null, "X")]));
    expect(plan).toMatchObject({ kind: "choose", chain: [{ id: "a" }, { id: "b" }], topAllowed: true, folders: [{ id: "x" }] });
  });

  it("only offers places its key fits, and nothing when the shared folder's key is gone", () => {
    const inShared = { id: "i", folderId: "gone", wrappedDek: wrapped("sk:S:1") };
    const data = vault([folder("s", null), folder("t", "s"), folder("plain", null)], [scope("S", "FOLDER", "s")]);
    const plan = restorePlan(inShared, [], data);
    expect(plan).toMatchObject({ kind: "choose", topAllowed: false, chain: null });
    expect(plan.kind === "choose" && plan.folders.map((f) => f.id).sort()).toEqual(["s", "t"]);
    expect(restorePlan({ ...inShared, wrappedDek: wrapped("sk:ERASED:1") }, [], data).kind).toBe("stuck");
  });

  it("a folder whose parent is in the bin may bring it back too", () => {
    expect(folderRestorePlan({ id: "b", parentId: "a" }, [{ id: "a", parentId: null, name: "A" }], vault([]))).toEqual({ kind: "choose", chain: [{ id: "a", name: "A" }] });
    expect(folderRestorePlan({ id: "b", parentId: "a" }, [], vault([folder("a", null)]))).toEqual({ kind: "direct" });
  });
});

describe("sharing rules", () => {
  const row = (id: string, data: Partial<ItemRow["data"]>, folderId: string | null = null): ItemRow =>
    ({ id, revision: 1, keyVersion: 1, folderId, templateId: null, updatedAt: "", data: { title: "", username: "", password: "", url: "", notes: "", ...data } }) as ItemRow;
  const def: ShareRuleDef = {
    name: "prod",
    scope: { kind: "vault" },
    match: "all",
    conditions: [{ field: "tag", op: "is", value: "Prod" }],
    recipients: [{ userId: "bob", email: "bob@example.com", fingerprint: "fp", level: "read" }],
  };

  it("matches without caring about case, on title, username, tag or website", () => {
    const empty = { templates: new Map() };
    expect(matchItem(def, row("1", { tags: ["prod", "db"] }), empty)).toBe(true);
    expect(matchItem(def, row("2", { tags: ["staging"] }), empty)).toBe(false);
    expect(matchItem({ match: "any", conditions: [{ field: "username", op: "starts_with", value: "svc-" }, { field: "url", op: "contains", value: "bank" }] }, row("3", { username: "SVC-backup" }), empty)).toBe(true);
  });

  it("shares what is new, skips who already has it, and lists what no longer matches", () => {
    const items = [row("a", { tags: ["prod"] }), row("b", { tags: ["prod"] }, "f"), row("c", { tags: ["prod"] }), row("old", { tags: ["dev"] })];
    const data = vault([folder("f", null)], [scope("F", "FOLDER", "f", "vk:1", [{ userId: "bob", email: "bob@example.com", level: "read", expiresAt: null }]), scope("C", "ITEM", "c")], items);
    const plan = planSync(def, new Set(["old"]), data, new Set());
    expect(plan.toShare.map((t) => t.row.id).sort()).toEqual(["a", "c"]); // b: Bob has its folder already
    expect(plan.toShare.find((t) => t.row.id === "c")!.scope?.id).toBe("C"); // c is shared already: add him to it
    expect(plan.covered).toBe(1);
    expect(plan.stale.map((s) => s.itemId)).toEqual(["old"]);
    expect(planSync(def, new Set(), data, new Set(["bob"])).toShare).toEqual([]); // he has the whole vault
  });
});

describe("icon references", () => {
  it("accepts built-in names and organization ids only", () => {
    expect(parseIconRef("lucide:Server")?.kind).toBe("lucide");
    expect(parseIconRef("lucide:NotAnIcon")).toBeNull();
    expect(parseIconRef("org:2f0c8a3e-1b2c-4d5e-8f90-123456789abc")).toEqual({ kind: "org", id: "2f0c8a3e-1b2c-4d5e-8f90-123456789abc" });
    expect(parseIconRef("org:../../etc")).toBeNull();
    expect(parseIconRef("javascript:alert(1)")).toBeNull();
    expect(parseIconRef(undefined)).toBeNull();
  });
});

describe("template files", () => {
  const def = { name: "Server", fields: [{ id: "host", label: "Host", kind: "text" as const, generator: true, sensitive: true }, { id: "pw", label: "Password", kind: "password" as const }] };

  it("round-trips the fields and drops what does not belong", () => {
    const file = toTemplateFile([{ ...def, source: { libraryId: "l", templateId: "t", revision: 1 } }]);
    expect(file.templates[0]).toEqual({ name: "Server", fields: [{ id: "host", label: "Host", kind: "text", generator: true, sensitive: true }, { id: "pw", label: "Password", kind: "password", sensitive: true }] });
    const back = parseTemplateFile(JSON.stringify(file));
    expect(back.templates).toHaveLength(1);
    expect(back.templates[0]).not.toHaveProperty("source");
  });

  it("refuses other files and lists invalid templates with the reason", () => {
    expect(() => parseTemplateFile("not json")).toThrow(/not JSON/);
    expect(() => parseTemplateFile(JSON.stringify({ hello: 1 }))).toThrow(/not a template file/);
    const r = parseTemplateFile(JSON.stringify({ format: "open-vault-templates", version: 1, templates: [{ name: "", fields: [] }, def] }));
    expect(r.templates).toHaveLength(1);
    expect(r.rejected[0]!.reason).toMatch(/name/);
  });

  it("names a copy when the name is taken", () => {
    expect(freeName("Server", new Set(["server", "server (2)"]))).toBe("Server (3)");
    expect(freeName("Wi-Fi", new Set())).toBe("Wi-Fi");
  });
});

describe("background lock", () => {
  it("is each person's choice until the organization sets it, then on for everyone and never longer", async () => {
    const { effectiveHiddenMinutes } = await import("./autolock");
    const off = { minutes: 5, lockWhenHidden: false, hiddenMinutes: 5 };
    const on15 = { minutes: 5, lockWhenHidden: true, hiddenMinutes: 15 };
    expect(effectiveHiddenMinutes(off, null)).toBeNull();
    expect(effectiveHiddenMinutes(on15, null)).toBe(15);
    expect(effectiveHiddenMinutes(off, 10)).toBe(10); // turned on by the organization
    expect(effectiveHiddenMinutes(on15, 10)).toBe(10); // capped
    expect(effectiveHiddenMinutes({ ...on15, hiddenMinutes: 1 }, 10)).toBe(1); // shorter is fine
  });
});

describe("start page", () => {
  it("is Overview by default and only ever a page of this app", () => {
    expect(DEFAULT_LANDING).toBe("/dashboard");
    for (const ok of ["/vault", "/access/users", "/sharing/by-me"]) expect(isLandingPath(ok)).toBe(true);
    for (const bad of [null, "", "//evil.example", "https://evil.example", "/vault?x=1", "javascript:alert(1)", "/Vault"]) expect(isLandingPath(bad)).toBe(false);
  });
});

describe("permissions in words", () => {
  it("groups keys, vaults and menus, and marks what only a Deny may name", () => {
    expect(permissionInfo("item.create")).toEqual({ group: "Keys (items in vaults)", label: "Add keys", content: true });
    expect(permissionInfo("vault.create").content).toBe(false);
    expect(permissionInfo("sharing.menu.view")).toMatchObject({ group: "Sharing", content: false });
    expect(isContent("template.manage")).toBe(true);
    expect(isContent("templates.export")).toBe(false);
    expect(permissionInfo("logs.manage_retention").label).toBe("Change the Data retention section");
    expect(permissionInfo("team.manage_members").label).toBe("Manage members");
  });
});

describe("backup schedules (ADR-019)", () => {
  it("turns the picked schedule into cron and back", () => {
    for (const cron of ["15 * * * *", "0 2 * * *", "30 23 * * 0", "5 1 28 * *"]) expect(toCron(fromCron(cron))).toBe(cron);
    expect(fromCron("0 2 * * 1")).toEqual({ kind: "weekly", weekday: 1, hour: 2, minute: 0 });
    expect(fromCron("*/30 * * * *")).toEqual({ kind: "custom", cron: "*/30 * * * *" });
    expect(fromCron("0 2 31 * *").kind).toBe("custom"); // day 31 is not in every month
  });

  it("describes a schedule in words", () => {
    expect(describeSchedule("0 2 * * *")).toBe("Every day at 02:00");
    expect(describeSchedule("0 * * * *")).toBe("Every hour, on the hour");
    expect(describeSchedule("30 3 * * 0")).toBe("Every Sunday at 03:30");
    expect(describeSchedule("0 4 1 * *")).toBe("Day 1 of every month at 04:00");
    expect(describeSchedule("0 */6 * * *")).toBe("Custom: 0 */6 * * *");
  });
});
