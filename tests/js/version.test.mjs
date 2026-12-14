import { test } from "node:test";
import assert from "node:assert/strict";
import { VERSIONS } from "../../assets/version.js";

test("version history: newest first, unique versions, dated", () => {
  assert.ok(VERSIONS.length > 0);
  const seen = new Set();
  for (const v of VERSIONS) {
    assert.match(v.version, /^\d+\.\d+(\.\d+)?$/);
    assert.match(v.date, /^\d{4}-\d{2}-\d{2}$/);
    assert.ok(v.note.trim());
    assert.ok(!seen.has(v.version), `v${v.version} listed twice`);
    seen.add(v.version);
  }
  const num = (s) => s.split(".").map(Number).concat(0, 0).slice(0, 3);
  for (let i = 1; i < VERSIONS.length; i++) {
    const [a, b] = [num(VERSIONS[i - 1].version), num(VERSIONS[i].version)];
    assert.ok(a[0] > b[0] || (a[0] === b[0] && (a[1] > b[1] || (a[1] === b[1] && a[2] > b[2]))), "newest first");
    assert.ok(VERSIONS[i - 1].date >= VERSIONS[i].date);
  }
});
