import { describe, expect, it } from "bun:test";
import path from "node:path";
import { spawnSync } from "node:child_process";

const suite = path.join(import.meta.dir, "backup-local.test.py");
const cases = [
  "test_wal_and_scratch_restore",
  "test_orphan_wal_no_shm_recovered_without_source_write",
  "test_failure_preserves_prior_and_cleans_stage",
  "test_retention_only_for_pairs",
];

describe("scripts/backup-local.py fixture suite", () => {
  for (const name of cases) {
    it(name, () => {
      const result = spawnSync("/usr/bin/python3", ["-I", suite, "LocalBackup." + name], {
        encoding: "utf8",
        timeout: 30000,
      });
      expect(result.status, result.stdout + result.stderr).toBe(0);
    });
  }
});
