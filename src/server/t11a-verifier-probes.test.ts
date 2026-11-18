import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createAuth, type Auth } from "@/lib/auth";
import { createTestDb } from "@/test/db";

vi.mock("server-only", () => ({}));
const { rowsOf } = await import("./board");

type TestDb = Awaited<ReturnType<typeof createTestDb>>["db"];
const BASE_URL = "http://localhost:3000";
let db: TestDb;
let close: () => Promise<void>;

const make = (enabled?: boolean): Auth =>
  createAuth({
    db,
    secret: "test-secret-with-at-least-thirty-two-chars",
    baseURL: BASE_URL,
    google: { clientId: "id", clientSecret: "secret" },
    ...(enabled === undefined ? {} : { rateLimit: { enabled } }),
  });

const signUp = (auth: Auth, headers: Record<string, string>) =>
  auth
    .handler(
      new Request(`${BASE_URL}/api/auth/sign-up/email`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: BASE_URL, ...headers },
        body: JSON.stringify({ name: "P", email: `p-${randomUUID()}@example.com`, password: "correct-horse-battery" }),
      }),
    )
    .then((response) => response.status);

beforeAll(async () => ({ db, close } = await createTestDb()));
afterAll(async () => close());

describe("T11a verifier probes", () => {
  it("default config uses database storage (off outside production)", async () => {
    const ctx = await make().$context;
    expect(ctx.rateLimit.storage).toBe("database");
    expect(ctx.rateLimit.enabled).toBe(false);
  });

  it("10 concurrent sign-ups from one IP on two instances: exactly 3 pass", async () => {
    const a = make(true);
    const b = make(true);
    const headers = { "x-vercel-forwarded-for": "203.0.113.200" };
    const statuses = await Promise.all(Array.from({ length: 10 }, (_, i) => signUp(i % 2 ? a : b, headers)));
    expect(statuses.filter((s) => s === 200)).toHaveLength(3);
    expect(statuses.filter((s) => s === 429)).toHaveLength(7);
    expect(rowsOf(await db.execute(sql`select count from rate_limit where key = '203.0.113.200|/sign-up/email'`))).toEqual([
      { count: 3 },
    ]);
  });

  it("stale rows of other keys are pruned when a window resets", async () => {
    await db.execute(sql`insert into rate_limit (id, key, count, last_request) values
      ('stale', '198.51.100.250|/sign-in/email', 3, ${Date.now() - 3_600_000}),
      ('reset', '203.0.113.201|/sign-up/email', 3, ${Date.now() - 11_000})`);
    expect(await signUp(make(true), { "x-vercel-forwarded-for": "203.0.113.201" })).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(rowsOf(await db.execute(sql`select key from rate_limit where id in ('stale','reset')`))).toEqual([
      { key: "203.0.113.201|/sign-up/email" },
    ]);
  });
});
