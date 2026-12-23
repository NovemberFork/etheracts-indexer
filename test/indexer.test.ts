// Runs the real program against an in-memory Postgres and a fake chain node.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { after, before, test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { SELECTORS } from "../src/decode.js";

const ROOT = path.resolve(import.meta.dirname, "..");
const CONTRACT = "0x" + "3d7".padStart(64, "0");
const LATEST = 45; // Indexed up to 43: two confirmations behind
const blockHash = (n: number) => "0x" + (0xb10c000 + n).toString(16);

let db: PGlite;
let socket: PGLiteSocketServer;
let node: http.Server;
let indexer: ChildProcess;
let output = "";
let failuresLeft = 3; // The second chunk fails this many times
const ranges: string[] = [];

const mint = (block: number, id: number) => ({
  from_address: CONTRACT,
  block_number: block,
  block_hash: blockHash(block),
  transaction_hash: "0x" + (0x7000 + id).toString(16),
  keys: [SELECTORS.Transfer, "0x0", "0xabc", "0x" + id.toString(16), "0x0"],
  data: [],
});
const EVENTS = [mint(12, 1), mint(12, 2), mint(25, 3), mint(41, 4)];

function answer(method: string, params: any): unknown {
  if (method === "starknet_specVersion") return "0.9.0";
  if (method === "starknet_chainId") return "0x534e5f4d41494e";
  if (method === "starknet_blockNumber") return LATEST;
  if (method === "starknet_getBlockWithTxHashes") {
    const n = (params.block_id ?? params[0]).block_number;
    return { block_hash: blockHash(n), block_number: n, timestamp: 1000 + n, transactions: [] };
  }
  if (method === "starknet_getEvents") {
    const filter = params.filter ?? params[0];
    const [from, to] = [filter.from_block.block_number, filter.to_block.block_number];
    ranges.push(`${from}-${to}`);
    if (from === 20 && failuresLeft-- > 0) throw new Error("rate limited");
    return { events: EVENTS.filter((e) => e.block_number >= from && e.block_number <= to) };
  }
  throw new Error(`unexpected call: ${method}`);
}

const rows = async (sql: string) => (await db.query<any>(sql)).rows;

async function until(what: string, check: () => Promise<boolean>) {
  for (let i = 0; i < 200; i++) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.fail(`timed out waiting for ${what}\n${output}`);
}

before(async () => {
  db = await PGlite.create({ extensions: { pgcrypto } });
  // What Supabase provides
  await db.exec("create schema extensions; create role anon; create role authenticated;");

  // A database from before these fixes, with one event stored twice
  await db.exec("create table _migrations (name text primary key, applied_at timestamptz not null default now())");
  for (const file of fs.readdirSync(path.join(ROOT, "sql")).sort()) {
    if (file >= "009") continue;
    await db.exec(fs.readFileSync(path.join(ROOT, "sql", file), "utf8"));
    await db.query("insert into _migrations (name) values ($1)", [file]);
  }
  for (const id of [1, 1, 2]) {
    await db.query(
      `insert into events (contract, block_number, block_hash, block_timestamp, tx_hash, event_index, name, payload)
       values ($1, 5, '0x5', 5, '0x5', $2, 'Transfer', $3)`,
      [CONTRACT, id, { token_id: `90${id}` }],
    );
  }

  socket = new PGLiteSocketServer({ db, port: 0, host: "127.0.0.1" });
  const listening = new Promise<number>((resolve) =>
    socket.addEventListener("listening", (e: any) => resolve(e.detail.port)),
  );
  await socket.start();
  const dbPort = await listening;

  node = http.createServer(async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    const { id, method, params } = JSON.parse(body);
    res.setHeader("content-type", "application/json");
    try {
      res.end(JSON.stringify({ jsonrpc: "2.0", id, result: answer(method, params) }));
    } catch (err) {
      res.end(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message: String(err) } }));
    }
  });
  await new Promise<void>((r) => node.listen(0, "127.0.0.1", r));

  indexer = spawn(process.execPath, ["--import", "tsx", "src/main.ts"], {
    cwd: ROOT,
    env: {
      PATH: process.env.PATH,
      RPC_URL: `http://127.0.0.1:${(node.address() as AddressInfo).port}`,
      DATABASE_URL: `postgres://postgres:postgres@127.0.0.1:${dbPort}/postgres?sslmode=disable`,
      CONTRACT_ADDRESS: "0x3d7", // Short form of the same address
      START_BLOCK: "10",
      CHUNK_BLOCKS: "10",
      CONFIRMATIONS: "", // Left empty in .env: use the default
      POLL_MS: "1000",
      CONTROL_SECRET: "correct horse",
    },
  });
  indexer.stdout!.on("data", (d) => (output += d));
  indexer.stderr!.on("data", (d) => (output += d));
});

after(async () => {
  indexer?.kill("SIGKILL");
  node?.close();
  await socket?.stop();
  await db?.close();
});

test("a catch-up that keeps failing halfway stores every event once", async () => {
  await until("block 43", async () =>
    (await rows("select block_number from checkpoints")).some((r) => Number(r.block_number) === 43),
  );
  assert.ok(failuresLeft < 0, "the failure was exercised");
  const stored = await rows(
    "select payload ->> 'token_id' as id, event_index from events where block_number >= 10 and source = 'chain' order by id",
  );
  assert.deepEqual(stored, [
    { id: "1", event_index: 0 },
    { id: "2", event_index: 1 },
    { id: "3", event_index: 0 },
    { id: "4", event_index: 0 },
  ]);
  assert.equal(ranges.filter((r) => r === "10-19").length, 1, "finished work isn't repeated");
  assert.deepEqual(await rows("select contract from checkpoints"), [{ contract: CONTRACT }]);
});

test("the copy that was already there is gone, and new ones are refused", async () => {
  const old = await rows("select event_index from events where block_number = 5 order by event_index");
  assert.deepEqual(old, [{ event_index: 1 }, { event_index: 2 }]);
  await assert.rejects(
    db.exec(`insert into events (contract, block_number, block_hash, block_timestamp, tx_hash, event_index, name, payload)
             select contract, block_number, block_hash, block_timestamp, tx_hash, event_index, name, payload from events limit 1`),
    /events_slot_uniq/,
  );
});

test("pause and resume need the right secret", async () => {
  const control = (action: string, token: string | null) =>
    db.query("select desired from indexer_control($1, $2)", [action, token]);
  await assert.rejects(control("pause", null), /denied/);
  await assert.rejects(control("pause", "wrong"), /denied/);
  await assert.rejects(control(null as any, "correct horse"), /bad action/);
  assert.deepEqual(await rows("select desired from indexer_status"), [{ desired: "running" }]);

  await control("pause", "correct horse");
  await until("paused", async () => (await rows("select mode from indexer_status"))[0].mode === "paused");
  await control("resume", "correct horse");
  await until("running", async () => (await rows("select mode from indexer_status"))[0].mode === "running");
});

test("it reports itself stopped when the container stops", async () => {
  const exited = new Promise((r) => indexer.once("exit", r));
  indexer.kill("SIGTERM");
  assert.equal(await exited, 0);
  assert.deepEqual(await rows("select mode from indexer_status"), [{ mode: "stopped" }]);
});
