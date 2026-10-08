import { execFileSync } from "node:child_process";
import { resolve } from "node:path";

export default function globalSetup() {
  execFileSync("node", [resolve(__dirname, "../../api/scripts/reset-test-db.cjs")], { stdio: "inherit", cwd: resolve(__dirname, "../../api") });
}
