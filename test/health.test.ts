import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { SELECTORS } from "../src/decode.js";
import { World, makeDatabase, mint, type ChainEvent } from "./harness.js";

let world: World;
const rows = (sql: string) => world.rows(sql);
const checkpoint = async () => (await rows("select * from checkpoints"))[0];
const health = async () => (await rows("select * from v_indexer_health"))[0];

// Token 1 moves to 0xdef, in a layout the code doesn't know
const strange: ChainEvent = {
  ...mint(12, 1),
  keys: [SELECTORS.Transfer, "0xabc", "0xdef", "0x1", "0x0", "0x99"],
};
const later: ChainEvent = { ...mint(12, 1), keys: [SELECTORS.Transfer, "0xdef", "0x123", "0x1", "0x0"] };
const newKind: ChainEvent = { ...mint(30, 9), keys: ["0x1234"], data: ["0x1"] };

before(async () => {
  world = new World(await makeDatabase("011"));
  world.events = [mint(12, 1), strange, later, newKind, mint(41, 2)];
  await world.start();
});
after(() => world?.close());

test("an event it can't read is kept, and the rest is indexed", async () => {
  await world.indexedUpTo(43);
  const unread = await rows("select block_number, event_index, keys, data, error from unread_events order by block_number");
  assert.deepEqual(unread.map((u) => [Number(u.block_number), u.event_index, u.keys, u.data]), [
    [12, 1, strange.keys, []],
    [30, 0, ["0x1234"], ["0x1"]],
  ]);
  assert.match(unread[0].error, /Transfer has a new layout/);
  assert.match(unread[1].error, /Unknown event type 0x1234/);
  assert.deepEqual(await rows("select event_index from events where block_number in (12, 41) order by id"), [
    { event_index: 0 }, { event_index: 2 }, { event_index: 0 },
  ]);
  const saved = await checkpoint();
  assert.equal(saved.unread_events, 2);
  assert.equal(Number(saved.block_timestamp), 1043);
});

test("a quiet check is one request, and new activity is still found right away", async () => {
  await new Promise((r) => setTimeout(r, 300));
  const from = world.calls.length;
  await world.until("three checks", async () => world.calls.length >= from + 3);
  assert.deepEqual([...new Set(world.calls.slice(from).map((c) => c.method))], ["starknet_getEvents"]);

  world.latest = 60;
  world.events.push(mint(50, 3));
  await world.indexedUpTo(58);
  assert.equal((await rows("select 1 from events where block_number = 50")).length, 1);
});

test("errors are remembered after it recovers, without the node's address", async () => {
  let failures = 3;
  world.interfere = () => (failures-- > 0 ? 429 : undefined);
  await world.until("recovery", async () => {
    const [status] = await rows("select last_error from indexer_status");
    return failures < 0 && status.last_error === null && (await rows("select 1 from indexer_errors")).length > 0;
  });
  const errors = await rows("select * from indexer_errors order by id");
  assert.equal(errors.reduce((sum, e) => sum + e.count, 0), 3);
  assert.deepEqual(errors.map((e) => e.message), [
    "RPC: starknet_getEvents 429: Too many requests",
    "RPC: starknet_blockNumber 429: Too many requests", // Twice in a row, one line
  ]);
  assert.doesNotMatch(JSON.stringify(errors), /private-api-key|127\.0\.0\.1/);
  const h = await health();
  assert.equal(h.failed_checks, 3);
  assert.equal(h.rate_limited, 3);
  assert.equal(h.failed_requests, 3);
  assert.ok(h.checks > h.failed_checks);
});

test("requests are counted, also across a restart", async () => {
  await world.stop();
  const before = await health();
  assert.equal(before.requests, world.calls.length);
  assert.equal(before.requests_this_month, before.requests);

  await new Promise((r) => setTimeout(r, 2500));
  // As if the code had learned the layout since
  await world.db.query("update unread_events set keys = $1 where block_number = 12", [
    JSON.stringify(strange.keys.slice(0, 5)),
  ]);
  world.run();
  await world.until("the restart", async () => (await checkpoint()).unread_events === 1);
  assert.ok((await health()).longest_gap_seconds >= 2, "the gap was noticed");
});

test("what it can read now takes its proper place", async () => {
  assert.deepEqual(await rows("select event_index from events where block_number = 12 order by id"), [
    { event_index: 0 }, { event_index: 1 }, { event_index: 2 },
  ]);
  assert.deepEqual(await rows("select owner from v_tokens where token_id = '1'"), [{ owner: "0x123" }]);
  assert.deepEqual(await rows("select block_number::int as n from unread_events"), [{ n: 30 }]);
});

test("a rewritten chain is repaired, and rows added by hand stay", async () => {
  await world.stop();
  await world.db.exec(`
    insert into events (contract, block_number, block_hash, block_timestamp, tx_hash, event_index, name, payload, source)
      select contract, 57, '0x1', 1, '0x1', 9990, 'VersionUpdated', '{}', 'ghost' from checkpoints;
    insert into events (contract, block_number, block_hash, block_timestamp, tx_hash, event_index, name, payload)
      select contract, 57, '0x1', 1, '0x1', 0, 'Transfer', '{"token_id":"77"}' from checkpoints;
    update checkpoints set block_hash = '0xdead';
    update recent_blocks set block_hash = '0xdead' where block_number > 43;`);
  world.latest = 70;
  world.run();
  await world.indexedUpTo(68);
  assert.deepEqual(await rows("select source from events where block_number = 57"), [{ source: "ghost" }]);
  assert.equal((await rows("select 1 from events where block_number = 50")).length, 1);
});

test("a second contract isn't mixed in", async () => {
  await world.stop();
  await world.db.exec("update checkpoints set contract = '0xother'");
  world.run();
  await world.until("the refusal", async () => /use one per contract/.test(world.output));
});
