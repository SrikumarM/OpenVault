import { encodePayload, type ShareRuleDef } from "@pm/crypto";
import { describe, expect, it } from "vitest";
import { parseIconRef } from "./icons";
import type { FolderRow, ItemRow, ScopeInfo, VaultData } from "./items";
import { folderRestorePlan, restorePlan } from "./restore";
import { matchItem, planSync } from "./share-rules";
import { freeName, parseTemplateFile, toTemplateFile } from "./template-file";

const wrapped = (kid: string) => encodePayload({ v: 1, alg: "A256GCM", kid, nonce: "n", ct: "c" });
const folder = (id: string, parentId: string | null, name = id): FolderRow => ({ id, parentId, revision: 1, templateId: null, name }) as FolderRow;
const scope = (id: string, scopeType: "FOLDER" | "ITEM", scopeId: string, parentKid = "vk:1", members: ScopeInfo["members"] = []): ScopeInfo => ({ id, scopeType, scopeId, keyVersion: 1, parentWrap: wrapped(parentKid), members });
const vault = (folders: FolderRow[], scopes: ScopeInfo[] = [], items: ItemRow[] = []): VaultData =>
  ({ folders: new Map(folders.map((f) => [f.id, f])), scopes: new Map(scopes.map((s) => [s.scopeId, s])), items: new Map(items.map((i) => [i.id, i])), templates: new Map(), ring: new Map() }) as VaultData;

describe("restore choices", () => {
  it("goes straight back when its folder is there", () => {
    expect(restorePlan({ id: "i", folderId: "a", wrappedDek: wrapped("vk:1") }, [], vault([folder("a", null)]))).toMatchObject({ kind: "direct", folderId: "a" });
    expect(restorePlan({ id: "i", folderId: null, wrappedDek: wrapped("vk:1") }, [], vault([]))).toMatchObject({ kind: "direct", folderId: null });
  });

  it("offers its folders back from the bin, other folders, or the top level", () => {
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
