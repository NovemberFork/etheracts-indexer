import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { CONTRACT, World, makeDatabase, mint } from "./harness.js";

let world: World;
let failuresLeft = 3; // The second chunk fails this many times

before(async () => {
  // A database from before the duplicate fix, with one event stored twice
  const db = await makeDatabase("009");
  for (const id of [1, 1, 2]) {
    await db.query(
      `insert into events (contract, block_number, block_hash, block_timestamp, tx_hash, event_index, name, payload)
       values ($1, 5, '0x5', 5, '0x5', $2, 'Transfer', $3)`,
      [CONTRACT, id, { token_id: `90${id}` }],
    );
  }
  world = new World(db);
  world.events = [mint(12, 1), mint(12, 2), mint(25, 3), mint(41, 4)];
  world.interfere = (method, params) => {
    if (method !== "starknet_getEvents") return;
    const { from_block, to_block } = params.filter ?? params[0];
    if (from_block.block_number === 20 && to_block !== "latest" && failuresLeft-- > 0) {
      throw new Error("rate limited");
    }
  };
  await world.start();
});

after(() => world?.close());

const rows = (sql: string) => world.rows(sql);

test("a catch-up that keeps failing halfway stores every event once", async () => {
  await world.indexedUpTo(43);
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
  const firstChunk = world.calls.filter(
    ({ method, params }) =>
      method === "starknet_getEvents" && (params.filter ?? params[0]).to_block.block_number === 19,
  );
  assert.equal(firstChunk.length, 1, "finished work isn't repeated");
  assert.deepEqual(await rows("select contract from checkpoints"), [{ contract: CONTRACT }]);
});

test("the copy that was already there is gone, and new ones are refused", async () => {
  const old = await rows("select event_index from events where block_number = 5 order by event_index");
  assert.deepEqual(old, [{ event_index: 1 }, { event_index: 2 }]);
  await assert.rejects(
    world.db.exec(`insert into events (contract, block_number, block_hash, block_timestamp, tx_hash, event_index, name, payload)
             select contract, block_number, block_hash, block_timestamp, tx_hash, event_index, name, payload from events limit 1`),
    /events_slot_uniq/,
  );
});

test("pause and resume need the right secret", async () => {
  const control = (action: string, token: string | null) =>
    world.db.query("select desired from indexer_control($1, $2)", [action, token]);
  await assert.rejects(control("pause", null), /denied/);
  await assert.rejects(control("pause", "wrong"), /denied/);
  await assert.rejects(control(null as any, "correct horse"), /bad action/);
  assert.deepEqual(await rows("select desired from indexer_status"), [{ desired: "running" }]);

  await control("pause", "correct horse");
  await world.until("paused", async () => (await rows("select mode from indexer_status"))[0].mode === "paused");
  await control("resume", "correct horse");
  await world.until("running", async () => (await rows("select mode from indexer_status"))[0].mode === "running");
});

test("it reports itself stopped when the container stops", async () => {
  assert.equal(await world.stop(), 0);
  assert.deepEqual(await rows("select mode from indexer_status"), [{ mode: "stopped" }]);
});
