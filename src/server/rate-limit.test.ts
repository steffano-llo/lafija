import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { CLIENT_IP_HEADERS, clientIpFromHeaders, createAuth, type Auth } from "@/lib/auth";
import { createTestDb } from "@/test/db";

vi.mock("server-only", () => ({}));

const { createDemoAccount } = await import("./demo");
const { rowsOf } = await import("./board");

// T11a (S7, L9 A2): Better Auth rate limiting stored in Postgres, so every serverless instance
// shares one count, keyed by the client IP from the trusted Vercel headers.

type TestDb = Awaited<ReturnType<typeof createTestDb>>["db"];
const BASE_URL = "http://localhost:3000";
const SECRET = "test-secret-with-at-least-thirty-two-chars";
const opened: (() => Promise<void>)[] = [];
let db: TestDb;

async function openDb(): Promise<TestDb> {
  const testDb = await createTestDb();
  opened.push(testDb.close);
  return testDb.db;
}

/** One auth instance with rate limiting on, as in production: one serverless instance. */
function instance(database: TestDb): Auth {
  return createAuth({
    db: database,
    secret: SECRET,
    baseURL: BASE_URL,
    google: { clientId: "id", clientSecret: "secret" },
    rateLimit: { enabled: true },
  });
}

/** Public email/password sign-up through the HTTP handler (the rate-limited path). Returns the status. */
async function signUp(auth: Auth, headers: Record<string, string>): Promise<number> {
  const response = await auth.handler(
    new Request(`${BASE_URL}/api/auth/sign-up/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: BASE_URL, ...headers },
      body: JSON.stringify({ name: "Rate", email: `rate-${randomUUID()}@example.com`, password: "correct-horse-battery" }),
    }),
  );
  return response.status;
}

async function rateRows(database: TestDb): Promise<{ key: string; count: number }[]> {
  return rowsOf<{ key: string; count: number }>(
    await database.execute(sql`select "key", "count" from "rate_limit" order by "key"`),
  );
}

beforeAll(async () => {
  db = await openDb();
});

afterAll(async () => {
  for (const close of opened.splice(0)) await close();
});

describe("rate limits live in the database (two serverless instances)", () => {
  it("a second instance sharing the database refuses the 4th sign-up from one client within 10 s", async () => {
    const first = instance(db);
    const second = instance(db);
    const client = { "x-vercel-forwarded-for": "203.0.113.10" };

    expect([await signUp(first, client), await signUp(first, client), await signUp(first, client)]).toEqual([200, 200, 200]);
    expect(await signUp(second, client)).toBe(429);
    expect(await rateRows(db)).toContainEqual({ key: "203.0.113.10|/sign-up/email", count: 3 });
    // Another client is not affected.
    expect(await signUp(second, { "x-vercel-forwarded-for": "203.0.113.11" })).toBe(200);
  });

  it("the count is the database's, not the process's: an instance on another database starts from zero", async () => {
    const client = { "x-vercel-forwarded-for": "203.0.113.20" };
    const shared = instance(db);
    for (let i = 0; i < 3; i += 1) expect(await signUp(shared, client)).toBe(200);
    expect(await signUp(shared, client)).toBe(429);

    const elsewhere = instance(await openDb());
    expect(await signUp(elsewhere, client)).toBe(200);
  });
});

describe("the client IP comes from the trusted headers", () => {
  it("keys by x-vercel-forwarded-for: a changing x-forwarded-for does not reset the count", async () => {
    const auth = instance(db);
    const statuses = [];
    for (const forwarded of ["198.51.100.1", "198.51.100.2", "198.51.100.3", "198.51.100.4"]) {
      statuses.push(await signUp(auth, { "x-vercel-forwarded-for": "203.0.113.30", "x-forwarded-for": forwarded }));
    }
    expect(statuses).toEqual([200, 200, 200, 429]);
  });

  it("different x-vercel-forwarded-for values are different clients even with one x-forwarded-for", async () => {
    const auth = instance(db);
    const statuses = [];
    for (const client of ["203.0.113.41", "203.0.113.42", "203.0.113.43", "203.0.113.44"]) {
      statuses.push(await signUp(auth, { "x-vercel-forwarded-for": client, "x-forwarded-for": "198.51.100.40" }));
    }
    expect(statuses).toEqual([200, 200, 200, 200]);
  });

  it("ignores headers that are not listed (x-real-ip, cf-connecting-ip)", async () => {
    const auth = instance(db);
    const statuses = [];
    for (let i = 1; i <= 4; i += 1) {
      statuses.push(
        await signUp(auth, {
          "x-vercel-forwarded-for": "203.0.113.50",
          "x-real-ip": `198.51.100.5${i}`,
          "cf-connecting-ip": `198.51.100.6${i}`,
        }),
      );
    }
    expect(statuses).toEqual([200, 200, 200, 429]);
  });

  it("skips a multi-value header (a client-supplied chain) and uses the next trusted one", async () => {
    const auth = instance(db);
    const statuses = [];
    for (const spoofed of ["1.1.1.1, 203.0.113.60", "2.2.2.2, 203.0.113.60", "3.3.3.3, 203.0.113.60", "4.4.4.4, 203.0.113.60"]) {
      statuses.push(await signUp(auth, { "x-vercel-forwarded-for": spoofed, "x-forwarded-for": "203.0.113.61" }));
    }
    expect(statuses).toEqual([200, 200, 200, 429]);
    expect(await rateRows(db)).toContainEqual({ key: "203.0.113.61|/sign-up/email", count: 3 });
  });

  it("clientIpFromHeaders follows the same order and single-value rule", () => {
    expect(CLIENT_IP_HEADERS).toEqual(["x-vercel-forwarded-for", "x-forwarded-for"]);
    const ip = (init: Record<string, string>) => clientIpFromHeaders(new Headers(init));
    expect(ip({ "x-vercel-forwarded-for": "203.0.113.70", "x-forwarded-for": "198.51.100.70" })).toBe("203.0.113.70");
    expect(ip({ "x-forwarded-for": " 198.51.100.71 " })).toBe("198.51.100.71");
    expect(ip({ "x-vercel-forwarded-for": "1.1.1.1, 203.0.113.72", "x-forwarded-for": "198.51.100.72" })).toBe("198.51.100.72");
    expect(ip({ "x-forwarded-for": "1.1.1.1, 198.51.100.73" })).toBeNull();
    expect(ip({ "x-real-ip": "198.51.100.74" })).toBeNull();
    expect(ip({})).toBeNull();
  });
});

describe("Try the demo stays limited across instances", () => {
  it("the 4th demo from one client within 10 s is refused by another instance", async () => {
    const clientIp = "203.0.113.80";
    const first = instance(db);
    for (let i = 0; i < 3; i += 1) {
      expect((await createDemoAccount(first, db, { baseURL: BASE_URL, clientIp })).ok).toBe(true);
    }
    await expect(createDemoAccount(instance(db), db, { baseURL: BASE_URL, clientIp })).resolves.toEqual({
      ok: false,
      reason: "rate_limited",
    });
    expect((await createDemoAccount(instance(db), db, { baseURL: BASE_URL, clientIp: "203.0.113.81" })).ok).toBe(true);
  });
});

describe("clientIpFromHeaders ignores values that are not an IP address", () => {
  it("falls back to the next trusted header", async () => {
    const { clientIpFromHeaders } = await import("@/lib/auth");
    expect(clientIpFromHeaders(new Headers({ "x-vercel-forwarded-for": "unknown", "x-forwarded-for": "203.0.113.9" }))).toBe("203.0.113.9");
    expect(clientIpFromHeaders(new Headers({ "x-vercel-forwarded-for": "2001:db8::1" }))).toBe("2001:db8::1");
    expect(clientIpFromHeaders(new Headers({ "x-forwarded-for": "not-an-ip" }))).toBeNull();
  });
});
