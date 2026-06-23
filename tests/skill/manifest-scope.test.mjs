import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { PRODUCT_SCOPE } from "../../skills/agentic-bookkeeping/scripts/lib/product-scope.mjs";

// Guard: package-export must embed the product-scope declaration in the manifest
// so the shipped handoff states what it does not compute.
test("package-export wires PRODUCT_SCOPE into the manifest object", async () => {
  const src = await readFile(
    "skills/agentic-bookkeeping/scripts/lib/package-export.mjs",
    "utf8",
  );
  assert.match(src, /import \{ PRODUCT_SCOPE \} from "\.\/product-scope\.mjs"/);
  assert.match(src, /scope: PRODUCT_SCOPE/);
});
