import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

/** Load the canonical PostgreSQL DDL migration script (9 RFC-002 tables + partial indexes). */
export function getPgInitSql(): string {
  return readFileSync(resolve(here, "../schema/001_init.sql"), "utf8");
}
