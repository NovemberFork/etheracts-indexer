import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { ROOT, makeDatabase } from "./harness.js";

const read = (file: string) => fs.readFileSync(path.join(ROOT, file), "utf8");
const activity = "select kind, token_id, from_addr, to_addr, tx_hash, tag, data from v_activity order by block_number, id";

test("the seed can be applied again without losing the first owner and versions", async () => {
  const db = await makeDatabase("011");
  const rows = async (sql: string) => (await db.query<any>(sql)).rows;
  await db.exec(read("seed/seed.sql"));
  const before = await rows(activity);
  const count = (await rows("select count(*)::int as n from events"))[0].n;

  await db.exec(read("sql/011_health.sql"));
  await db.exec(read("sql/011_health.sql")); // Safe to run twice
  assert.deepEqual(await rows(activity), before, "the new activity view shows the same history");

  await db.exec(read("seed/seed.sql"));
  assert.equal((await rows("select count(*)::int as n from events"))[0].n, count);
  const [state] = await rows("select total_supply::int as supply, max_supply, version, owner from v_collection");
  assert.deepEqual(state, {
    supply: 111,
    max_supply: "1111",
    version: 4,
    owner: "0x280dcce9a73506ce6b5a1e605e8082b4c3ecb408d18e556968b7e8aac44cf2d",
  });
  await db.close();
});

test("a token moving twice in one transaction shows both moves", async () => {
  const db = await makeDatabase();
  const add = (index: number, name: string, from: string, to: string) =>
    db.query(
      `insert into events (contract, block_number, block_hash, block_timestamp, tx_hash, event_index, name, payload)
       values ('0x1', 1, '0x1', 1, '0x1', $1, $2, $3)`,
      [index, name, { token_id: "5", from, to }],
    );
  await add(0, "Transfer", "0xa", "0xb");
  await add(1, "Transfer", "0xb", "0xc");
  await add(2, "ArtifactPreserved", "0xb", "0xc");
  const { rows } = await db.query<any>("select kind, to_addr from v_activity where tx_hash = '0x1' order by id");
  assert.deepEqual(rows, [
    { kind: "wipe-transfer", to_addr: "0xb" },
    { kind: "save-transfer", to_addr: "0xc" },
  ]);
  await db.close();
});
