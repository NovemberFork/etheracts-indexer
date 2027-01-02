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

/** The website's request, from one address. Gives the HTTP status it would get. */
const control = (action: string | null, token: string | null, address = "1.1.1.1") =>
  world.db.transaction(async (tx) => {
    await tx.query("select set_config('request.headers', $1, true)", [JSON.stringify({ "x-forwarded-for": address })]);
    await tx.query("select set_config('response.status', '200', true)");
    await tx.query("select indexer_control($1, $2)", [action, token]);
    const { rows } = await tx.query<{ status: string }>("select current_setting('response.status') as status");
    return Number(rows[0].status);
  });
const desired = async () => (await rows("select desired from indexer_status"))[0].desired;

test("pause and resume need the right secret", async () => {
  assert.equal(await control("pause", null), 403);
  assert.equal(await control("pause", "wrong"), 403);
  await assert.rejects(control(null, "correct horse"), /bad action/);
  assert.equal(await desired(), "running");

  assert.equal(await control("pause", "correct horse"), 200);
  await world.until("paused", async () => (await rows("select mode from indexer_status"))[0].mode === "paused");
  assert.equal(await control("resume", "correct horse"), 200);
  await world.until("running", async () => (await rows("select mode from indexer_status"))[0].mode === "running");
});

test("ten wrong secrets make that caller wait, and nobody else", async () => {
  const guesser = "2.2.2.2";
  for (let i = 0; i < 10; i++) assert.equal(await control("pause", `guess ${i}`, guesser), 403);
  assert.equal(await control("pause", "correct horse", guesser), 429, "even the right one, or it would give it away");
  assert.equal(await desired(), "running");
  assert.equal(await control("resume", "correct horse"), 200);

  await world.db.exec("update indexer_wrong_guesses set at = at - interval '16 minutes'");
  assert.equal(await control("resume", "correct horse", guesser), 200);
  assert.equal(await control("pause", "wrong", guesser), 403);
  assert.deepEqual(await rows("select count(*)::int as n from indexer_wrong_guesses"), [{ n: 1 }], "old ones are cleared");
});

test("it reports itself stopped when the container stops", async () => {
  assert.equal(await world.stop(), 0);
  assert.deepEqual(await rows("select mode from indexer_status"), [{ mode: "stopped" }]);
});
