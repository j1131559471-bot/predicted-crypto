// Steady Crypto Basket — sandbox entrypoint for predicted-crypto-week-02.
// The live bot runs outside the grader; this program's only job is to
// validate the committed bind receipt and copy it to the output mount.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const searchRoots = [process.env.MAKEFUN_BOT_DIR ?? "/bot", process.cwd()];
const receiptPath = searchRoots
  .map((root) => join(root, "PREDICTED.json"))
  .find((candidate) => existsSync(candidate));
if (!receiptPath) throw new Error("PREDICTED.json not found in bot dir or cwd");

const raw = readFileSync(receiptPath, "utf8");
const parsed = JSON.parse(raw) as Record<string, unknown>;
for (const field of ["handle", "order", "receipt"]) {
  if (parsed[field] === undefined || parsed[field] === null || parsed[field] === "") {
    throw new Error(`PREDICTED.json missing ${field}`);
  }
}
const outFile = join(process.env.MAKEFUN_OUTPUT_DIR ?? "/output", "PREDICTED.json");
mkdirSync(dirname(outFile), { recursive: true });
writeFileSync(outFile, raw.endsWith("\n") ? raw : `${raw}\n`, "utf8");
console.log(`crypto bind receipt -> ${outFile} (handle=${String(parsed.handle)})`);
