// The real program, an in-memory Postgres and a fake chain node.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { SELECTORS } from "../src/decode.js";

export const ROOT = path.resolve(import.meta.dirname, "..");
export const CONTRACT = "0x" + "3d7".padStart(64, "0");
export const blockHash = (n: number) => "0x" + (0xb10c000 + n).toString(16);

export interface ChainEvent {
  block_number: number;
  transaction_hash: string;
  keys: string[];
  data: string[];
}
export const mint = (block: number, id: number): ChainEvent => ({
  block_number: block,
  transaction_hash: "0x" + (0x7000 + id).toString(16),
  keys: [SELECTORS.Transfer, "0x0", "0xabc", "0x" + id.toString(16), "0x0"],
  data: [],
});

/** Migrations up to but not including `before`, in what Supabase provides. */
export async function makeDatabase(before = "999"): Promise<PGlite> {
  const db = await PGlite.create({ extensions: { pgcrypto } });
  await db.exec("create schema extensions; create role anon; create role authenticated;");
  await db.exec("create table _migrations (name text primary key, applied_at timestamptz not null default now())");
  for (const file of fs.readdirSync(path.join(ROOT, "sql")).sort()) {
    if (file >= before) continue;
    await db.exec(fs.readFileSync(path.join(ROOT, "sql", file), "utf8"));
    await db.query("insert into _migrations (name) values ($1)", [file]);
  }
  return db;
}

export class World {
  latest = 45; // Indexed up to 43: two confirmations behind
  events: ChainEvent[] = [];
  /** Return an HTTP status or throw to fail a request. */
  interfere: (method: string, params: any) => number | void = () => {};
  calls: { method: string; params: any }[] = [];
  output = "";
  private closers: (() => unknown)[] = [];
  private env: Record<string, string> = {};
  indexer!: ChildProcess;

  constructor(readonly db: PGlite) {}

  private answer(method: string, params: any): unknown {
    if (method === "starknet_specVersion") return "0.9.0";
    if (method === "starknet_chainId") return "0x534e5f4d41494e";
    if (method === "starknet_blockNumber") return this.latest;
    if (method === "starknet_getBlockWithTxHashes") {
      const n = (params.block_id ?? params[0]).block_number;
      return { block_hash: blockHash(n), block_number: n, timestamp: 1000 + n, transactions: [] };
    }
    if (method === "starknet_getEvents") {
      const filter = params.filter ?? params[0];
      const from = filter.from_block.block_number;
      const to = filter.to_block === "latest" ? this.latest : filter.to_block.block_number;
      return {
        events: this.events
          .filter((e) => e.block_number >= from && e.block_number <= to)
          .map((e) => ({ ...e, from_address: CONTRACT, block_hash: blockHash(e.block_number) })),
      };
    }
    throw new Error(`unexpected call: ${method}`);
  }

  async start(env: Record<string, string> = {}) {
    const socket = new PGLiteSocketServer({ db: this.db, port: 0, host: "127.0.0.1" });
    const listening = new Promise<number>((resolve) =>
      socket.addEventListener("listening", (e: any) => resolve(e.detail.port)),
    );
    await socket.start();
    const dbPort = await listening;

    const node = http.createServer(async (req, res) => {
      let body = "";
      for await (const part of req) body += part;
      const { id, method, params } = JSON.parse(body);
      this.calls.push({ method, params });
      res.setHeader("content-type", "application/json");
      try {
        const status = this.interfere(method, params);
        if (status) {
          res.statusCode = status;
          res.end(JSON.stringify({ jsonrpc: "2.0", id, error: { code: status, message: "Too many requests" } }));
          return;
        }
        res.end(JSON.stringify({ jsonrpc: "2.0", id, result: this.answer(method, params) }));
      } catch (err) {
        res.end(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message: String(err) } }));
      }
    });
    await new Promise<void>((r) => node.listen(0, "127.0.0.1", r));
    this.closers.push(() => node.close(), () => socket.stop(), () => this.db.close());

    this.env = {
      PATH: process.env.PATH!,
      RPC_URL: `http://127.0.0.1:${(node.address() as AddressInfo).port}/v2/a-very-private-api-key`,
      DATABASE_URL: `postgres://postgres:postgres@127.0.0.1:${dbPort}/postgres?sslmode=disable`,
      CONTRACT_ADDRESS: "0x3d7", // Short form of the same address
      START_BLOCK: "10",
      CHUNK_BLOCKS: "10",
      CONFIRMATIONS: "", // Left empty in .env: use the default
      POLL_MS: "1000",
      CONTROL_SECRET: "correct horse",
      ...env,
    };
    this.run();
  }

  run() {
    this.indexer = spawn(process.execPath, ["--import", "tsx", "src/main.ts"], { cwd: ROOT, env: this.env });
    this.indexer.stdout!.on("data", (d) => (this.output += d));
    this.indexer.stderr!.on("data", (d) => (this.output += d));
  }

  async stop() {
    const exited = new Promise((r) => this.indexer.once("exit", r));
    this.indexer.kill("SIGTERM");
    return exited;
  }

  async close() {
    this.indexer?.kill("SIGKILL");
    for (const close of this.closers) await close();
  }

  /**
   * Read the database. It has one session, shared with the indexer, so unlike
   * in a real one a read can land in the middle of a save: then it asks again.
   */
  rows = async (sql: string): Promise<any[]> => {
    for (;;) {
      const [saving, result] = await this.db.exec(`select pg_current_xact_id_if_assigned() is not null as now; ${sql}`);
      if (!saving.rows[0].now) return result.rows;
      await new Promise((r) => setTimeout(r, 5));
    }
  };

  async until(what: string, check: () => Promise<boolean>) {
    for (let i = 0; i < 200; i++) {
      if (await check()) return;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.fail(`timed out waiting for ${what}\n${this.output}`);
  }

  indexedUpTo = (block: number) =>
    this.until(`block ${block}`, async () =>
      (await this.rows("select block_number from checkpoints")).some((r) => Number(r.block_number) === block),
    );
}
