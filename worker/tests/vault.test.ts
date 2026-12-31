// @vitest-environment node
import { describe, expect, it } from "vitest";
import worker from "../src/index";

const ORIGIN = "https://caryon.pages.dev";
const VAULT_ID = "550e8400-e29b-41d4-a716-446655440000";
const DEVICE_ID = "6ba7b810-9dad-11d1-80b4-00c04fd430c8";

type WorkerEnv = Parameters<typeof worker.fetch>[1];
type VaultRow = Record<string, unknown>;

class FakeStatement {
  private bindings: unknown[] = [];

  constructor(
    private readonly db: FakeD1,
    private readonly sql: string
  ) {}

  bind(...values: unknown[]): FakeStatement {
    this.bindings = values;
    return this;
  }

  async first<T>(): Promise<T | null> {
    return this.db.first<T>(this.sql, this.bindings);
  }

  async run(): Promise<{ success: true }> {
    this.db.run(this.sql, this.bindings);
    return { success: true };
  }
}

class FakeD1 {
  readonly pairedDevices = new Set<string>();
  readonly vaultRows = new Map<string, VaultRow>();

  prepare(sql: string): FakeStatement {
    return new FakeStatement(this, sql);
  }

  first<T>(sql: string, bindings: unknown[]): T | null {
    if (sql.includes("SELECT revoked FROM paired_devices")) {
      const key = `${String(bindings[0])}:${String(bindings[1])}`;
      return (this.pairedDevices.has(key) ? { revoked: 0 } : null) as T | null;
    }
    if (sql.includes("FROM vault_meta WHERE vault_id = ?")) {
      return (this.vaultRows.get(String(bindings[0])) ?? null) as T | null;
    }
    throw new Error(`Requête SELECT inattendue: ${sql}`);
  }

  run(sql: string, bindings: unknown[]): void {
    if (!sql.includes("INSERT INTO vault_meta")) {
      throw new Error(`Requête RUN inattendue: ${sql}`);
    }
    const [
      vault_id,
      version,
      created_at,
      kdf,
      salt,
      wrapped_master_key,
      wrap_iv,
      verifier,
      verifier_iv,
      auto_lock_ms,
      updated_at,
      updated_by_device_id,
    ] = bindings;
    this.vaultRows.set(String(vault_id), {
      vault_id,
      version,
      created_at,
      kdf,
      salt,
      wrapped_master_key,
      wrap_iv,
      verifier,
      verifier_iv,
      auto_lock_ms,
      updated_at,
      updated_by_device_id,
    });
  }
}

function makeEnv(): { db: FakeD1; env: WorkerEnv } {
  const db = new FakeD1();
  const env = {
    DB: db,
    BUCKET: {},
    ALLOWED_ORIGIN: ORIGIN,
  } as unknown as WorkerEnv;
  return { db, env };
}

function vaultBody() {
  return {
    vaultId: VAULT_ID,
    version: 1,
    createdAt: "2025-01-15T10:00:00.000Z",
    kdf: JSON.stringify({ algorithm: "argon2id", memoryKiB: 64, iterations: 1 }),
    salt: "AAAAAAAAAAAAAAAAAAAAAA",
    wrappedMasterKey: "wrapped-key-base64url-content",
    wrapIv: "wrap-iv-base64url",
    verifier: "verifier-base64url-content",
    verifierIv: "verifier-iv-base64url",
    autoLockMs: 900000,
    deviceId: DEVICE_ID,
  };
}

function vaultRequest(method: "PUT" | "GET", body?: ReturnType<typeof vaultBody>): Request {
  return new Request(
    `https://velora-sync.test/vault${method === "GET" ? `?vaultId=${VAULT_ID}` : ""}`,
    {
      method,
      headers: {
        Origin: ORIGIN,
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    }
  );
}

describe("worker /vault", () => {
  it("autorise le preflight CORS de PUT /vault", async () => {
    const { env } = makeEnv();
    const res = await worker.fetch(
      new Request("https://velora-sync.test/vault", {
        method: "OPTIONS",
        headers: {
          Origin: ORIGIN,
          "Access-Control-Request-Method": "PUT",
          "Access-Control-Request-Headers": "content-type",
        },
      }),
      env
    );

    expect(res.status).toBe(204);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe(ORIGIN);
    expect(res.headers.get("Access-Control-Allow-Methods")).toContain("PUT");
  });

  it("écrit les métadonnées dans D1 puis les retourne avec GET /vault", async () => {
    const { db, env } = makeEnv();
    db.pairedDevices.add(`${VAULT_ID}:${DEVICE_ID}`);

    const putRes = await worker.fetch(vaultRequest("PUT", vaultBody()), env);
    expect(putRes.status).toBe(200);
    expect(db.vaultRows.size).toBe(1);

    const getRes = await worker.fetch(vaultRequest("GET"), env);
    expect(getRes.status).toBe(200);
    const meta = await getRes.json();
    expect(meta).toMatchObject({
      vaultId: VAULT_ID,
      version: 1,
      createdAt: "2025-01-15T10:00:00.000Z",
      salt: "AAAAAAAAAAAAAAAAAAAAAA",
      wrappedMasterKey: "wrapped-key-base64url-content",
      wrapIv: "wrap-iv-base64url",
      verifier: "verifier-base64url-content",
      verifierIv: "verifier-iv-base64url",
      autoLockMs: 900000,
    });
  });

  it("refuse PUT /vault sans écrire si l’appareil n’est pas appairé", async () => {
    const { db, env } = makeEnv();

    const res = await worker.fetch(vaultRequest("PUT", vaultBody()), env);

    expect(res.status).toBe(403);
    expect(db.vaultRows.size).toBe(0);
  });
});
