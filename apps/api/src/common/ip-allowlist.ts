import { BlockList, isIP } from "node:net";
import { parseIpRange } from "@pm/validation";

/** An IPv4 address that arrives as IPv6 ("::ffff:203.0.113.7") is compared as IPv4. */
export function normalizeIp(ip: string | undefined): string | null {
  if (!ip) return null;
  const v4 = ip.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i);
  const out = v4 ? v4[1]! : ip;
  return isIP(out) ? out : null;
}

let built: { key: string; list: BlockList } | null = null;

function listOf(entries: readonly string[]): BlockList {
  const key = entries.join("\n");
  if (built?.key === key) return built.list;
  const list = new BlockList();
  for (const e of entries) {
    const r = parseIpRange(e);
    if (!r) continue;
    const type = r.family === 4 ? "ipv4" : "ipv6";
    if (r.prefix === null) list.addAddress(r.address, type);
    else list.addSubnet(r.address, r.prefix, type);
  }
  built = { key, list };
  return list;
}

/** Whether an address may use the app. An empty list allows everyone; an unknown address is refused by a list. */
export function ipAllowed(entries: readonly string[], ip: string | undefined): boolean {
  if (!entries.length) return true;
  const address = normalizeIp(ip);
  if (!address) return false;
  return listOf(entries).check(address, isIP(address) === 4 ? "ipv4" : "ipv6");
}
