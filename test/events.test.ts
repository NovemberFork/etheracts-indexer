// events.json is what the website relies on. These keep it true.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { SELECTORS, decodeEvent } from "../src/decode.js";
import { ROOT, World, makeDatabase } from "./harness.js";

const read = (file: string) => fs.readFileSync(path.join(ROOT, file), "utf8");
const list: { events: Record<string, string[]>; activityKinds: string[]; sources: string[] } =
  JSON.parse(read("events.json"));
const sql = fs.readdirSync(path.join(ROOT, "sql")).map((file) => read(`sql/${file}`)).join("\n");
const found = (pattern: RegExp) => [...new Set([...sql.matchAll(pattern)].map((m) => m[1]))].sort();

/** The shortest event of this kind that can be read. */
function anyEvent(name: keyof typeof SELECTORS) {
  for (let keys = 0; keys < 6; keys++) {
    for (let data = 0; data < 6; data++) {
      try {
        const felts = (n: number) => Array<string>(n).fill("0x0");
        return decodeEvent([SELECTORS[name], ...felts(keys)], felts(data));
      } catch {}
    }
  }
  assert.fail(`${name} can't be read`);
}

test("lists every event, with exactly what is stored", () => {
  const stored = (Object.keys(SELECTORS) as (keyof typeof SELECTORS)[]).map((name) => {
    const event = anyEvent(name);
    return [event.name, Object.keys(event.payload).sort()];
  });
  const listed = Object.entries(list.events).map(([name, keys]) => [name, [...keys].sort()]);
  assert.deepEqual(listed.sort(), stored.sort());
});

test("sql/ only uses names from the list", () => {
  const names = [...found(/name = '(\w+)'/g), ...found(/name in \(([^)]+)\)/g).flatMap((s) => s.match(/\w+/g)!)];
  const keys = found(/payload ->> '(\w+)'/g);
  assert.ok(names.length > 5 && keys.length > 5, "the search finds them");
  assert.deepEqual(names.filter((name) => !(name in list.events)), []);
  assert.deepEqual(keys.filter((key) => !Object.values(list.events).flat().includes(key)), []);
});

test("the activity view and the database agree with the list", async () => {
  const db = await makeDatabase();
  await db.exec(read("seed/seed.sql"));
  const kinds = await db.query<{ kind: string }>("select distinct kind from v_activity");
  assert.deepEqual(kinds.rows.map((r) => r.kind).sort(), [...list.activityKinds].sort());
  const add = (source: string) =>
    db.query(
      `insert into events (contract, block_number, block_hash, block_timestamp, tx_hash, event_index, name, payload, source)
       values ('0x1', 1, '0x1', 1, '0x1', $1, 'Upgraded', '{}', $2)`,
      [list.sources.indexOf(source) + 1, source],
    );
  for (const source of list.sources) await add(source);
  await assert.rejects(add("somewhere else"), /events_source_known/);
  await db.close();
});

test("no table can be read or written by accident", async () => {
  const db = await makeDatabase();
  const open = await db.query(
    "select relname from pg_class where relnamespace = 'public'::regnamespace and relkind = 'r' and not relrowsecurity and relname <> '_migrations'",
  );
  assert.deepEqual(open.rows, []);
  await db.close();
});

test("a file in sql/ that was edited too late is reported, and indexing goes on", async () => {
  const db = await makeDatabase();
  await db.exec("alter table _migrations add column sha256 text");
  await db.exec("update _migrations set sha256 = 'something else' where name = '004_event_timestamps.sql'");
  const world = new World(db);
  try {
    await world.start();
    await world.indexedUpTo(43);
    await world.until("the error", async () => (await world.rows("select 1 from indexer_errors")).length > 0);
    const errors = await world.rows("select message from indexer_errors");
    assert.equal(errors.length, 1);
    assert.match(errors[0].message, /004_event_timestamps\.sql was edited/);
    const unknown = await world.rows("select name from _migrations where sha256 is null");
    assert.deepEqual(unknown, [], "the others are remembered from now on");
  } finally {
    await world.close();
  }
});
