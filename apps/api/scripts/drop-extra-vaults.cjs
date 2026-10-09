/*
 * One-off cleanup for the move to "one vault per person": keeps each user's oldest owned vault and deletes the
 * others (items, folders, history, templates, files and key envelopes go with them).
 *
 * Dry run by default; nothing changes until `--apply` is given. Refuses a *_test database unless `--allow-test`.
 *   DATABASE_URL=postgresql://... node scripts/drop-extra-vaults.cjs           # shows what would go
 *   DATABASE_URL=postgresql://... node scripts/drop-extra-vaults.cjs --apply   # deletes it
 */
const { PrismaClient } = require("@prisma/client");

(async () => {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("Set DATABASE_URL to the database to clean up");
  const dbName = new URL(url).pathname.slice(1);
  const apply = process.argv.includes("--apply");
  if (dbName.endsWith("_test") && !process.argv.includes("--allow-test")) throw new Error(`Refusing to touch the test database ${dbName} without --allow-test`);

  const prisma = new PrismaClient({ datasourceUrl: url });
  try {
    const vaults = await prisma.vault.findMany({ where: { ownerId: { not: null } }, select: { id: true, ownerId: true, createdAt: true }, orderBy: { createdAt: "asc" } });
    const kept = new Set();
    const extra = [];
    for (const v of vaults) {
      if (kept.has(v.ownerId)) extra.push(v);
      else kept.add(v.ownerId);
    }
    console.log(`Database ${dbName}: ${vaults.length} owned vaults, ${kept.size} people, ${extra.length} extra vault(s) to remove.`);
    for (const v of extra) {
      const items = await prisma.item.count({ where: { vaultId: v.id } });
      console.log(`  ${v.id} (owner ${v.ownerId}, created ${v.createdAt.toISOString()}, ${items} items)`);
    }
    if (!apply) {
      console.log("Dry run: nothing was changed. Run again with --apply to delete these vaults.");
      return;
    }
    for (const v of extra) {
      await prisma.$transaction(async (tx) => {
        const [items, folders] = await Promise.all([tx.item.findMany({ where: { vaultId: v.id }, select: { id: true } }), tx.folder.findMany({ where: { vaultId: v.id }, select: { id: true } })]);
        await tx.grant.deleteMany({
          where: { OR: [{ scopeType: "vault", scopeId: v.id }, { scopeType: "folder", scopeId: { in: folders.map((f) => f.id) } }, { scopeType: "item", scopeId: { in: items.map((i) => i.id) } }] },
        });
        await tx.invitation.deleteMany({ where: { kind: "SHARE", usedAt: null, payload: { path: ["vaultId"], equals: v.id } } });
        await tx.vault.delete({ where: { id: v.id } }); // the rest cascades
      });
      console.log(`  deleted ${v.id}`);
    }
    console.log("Done.");
  } finally {
    await prisma.$disconnect();
  }
})().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
