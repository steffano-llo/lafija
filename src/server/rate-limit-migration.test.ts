import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterEach, describe, expect, it } from "vitest";

// Migration 0012 (Better Auth rate-limit table, T11a) on a database populated through 0011.

const migrationsFolder = fileURLToPath(new URL("../../drizzle", import.meta.url));
const scratch: string[] = [];
const clients: PGlite[] = [];

afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function migrationsUpTo(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), "lafija-migrations-"));
  scratch.push(dir);
  cpSync(migrationsFolder, dir, { recursive: true });
  const journalPath = join(dir, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8")) as { entries: { tag: string }[] };
  const last = journal.entries.findIndex((entry) => entry.tag.startsWith(prefix));
  if (last < 0) throw new Error(`no migration ${prefix}`);
  journal.entries = journal.entries.slice(0, last + 1);
  writeFileSync(journalPath, JSON.stringify(journal));
  return dir;
}

describe("migration 0012 (rate limit storage)", () => {
  it("adds an empty rate_limit table and leaves every existing table's rows unchanged", async () => {
    const client = new PGlite();
    clients.push(client);
    const db = drizzle({ client });
    await migrate(db, { migrationsFolder: migrationsUpTo("0011") });
    await client.exec(`
      insert into "user" (id, name, email, email_verified) values
        ('u1', 'One', 'one@example.com', true),
        ('d1', 'Demo user', 'demo-0123456789abcdef01234567@demo.lafija.invalid', false);
      insert into session (id, expires_at, token, user_id) values ('s1', now() + interval '1 day', 'tok', 'u1');
      insert into user_settings (user_id, time_zone) values ('u1', 'Europe/Madrid');
      insert into company (id, user_id, name) values ('c1', 'u1', 'Acme');
      insert into stage (id, user_id, name, category, position) values ('st1', 'u1', 'Applied', 'active', 0);
      insert into application (id, user_id, company_id, stage_id, role, position, source) values
        ('a1', 'u1', 'c1', 'st1', 'Dev', 'a0', 'LinkedIn');
      insert into demo_account (user_id, email, created_at, expires_at) values
        ('d1', 'demo-0123456789abcdef01234567@demo.lafija.invalid', now(), now() + interval '24 hours');
    `);
    const tables = ["user", "session", "user_settings", "company", "stage", "application", "demo_account"];
    const snapshot = async () => {
      const rows: Record<string, unknown[]> = {};
      for (const table of tables) rows[table] = (await client.query(`select * from "${table}" order by 1`)).rows;
      return rows;
    };
    const before = await snapshot();

    await migrate(db, { migrationsFolder: migrationsUpTo("0012") });

    expect(await snapshot()).toEqual(before);
    expect((await client.query(`select count(*)::int as n from rate_limit`)).rows).toEqual([{ n: 0 }]);
    const columns = await client.query<{ column_name: string; data_type: string; is_nullable: string }>(
      `select column_name, data_type, is_nullable from information_schema.columns
       where table_name = 'rate_limit' order by ordinal_position`,
    );
    expect(columns.rows).toEqual([
      { column_name: "id", data_type: "text", is_nullable: "NO" },
      { column_name: "key", data_type: "text", is_nullable: "NO" },
      { column_name: "count", data_type: "integer", is_nullable: "NO" },
      { column_name: "last_request", data_type: "bigint", is_nullable: "NO" },
    ]);
    // One row per key: Better Auth relies on the unique key when two instances create it at once.
    await client.exec(`insert into rate_limit (id, key, count, last_request) values ('r1', '203.0.113.1|/sign-up/email', 1, 1)`);
    await expect(
      client.exec(`insert into rate_limit (id, key, count, last_request) values ('r2', '203.0.113.1|/sign-up/email', 1, 2)`),
    ).rejects.toThrow(/rate_limit_key_unique/);
  });
});
