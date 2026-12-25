import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { SELECTORS, bytesToString, decodeEvent, isIgnored } from "../src/decode.js";
import { Health } from "../src/health.js";

const real: { keys: string[]; data: string[] }[] = JSON.parse(
  fs.readFileSync(new URL("./events.json", import.meta.url), "utf8"),
);

test("reads every real event since the upgrade", () => {
  const names = real.map((e) => decodeEvent(e.keys, e.data).name);
  assert.deepEqual([...new Set(names)].sort(), [
    "ArtifactAssigned", "ArtifactEngraved", "ArtifactPreserved", "Transfer", "Upgraded",
  ]);
});

test("a changed layout is never guessed at", () => {
  for (const { keys, data } of real) {
    assert.throws(() => decodeEvent(keys, [...data, "0x1"]), /layout/);
    assert.throws(() => decodeEvent([...keys, "0x1"], data), /layout/);
    assert.throws(() => decodeEvent(keys.slice(0, -1), data), /layout|Unknown/);
    if (data.length) assert.throws(() => decodeEvent(keys, data.slice(0, -1)), /layout/);
  }
  assert.throws(() => decodeEvent([], []), /Unknown/);
});

test("text the database can't hold is still readable", () => {
  // "a", a zero byte, "b"
  assert.equal(bytesToString(["0x3", "0x1", "0x" + "610062".padEnd(32, "0")]), "a\ufffdb");
  const uri = decodeEvent([SELECTORS.BaseURIUpdated], ["0x0", "0x6100", "0x2"]);
  assert.deepEqual(uri.payload, { new_uri: "a\ufffd" });
});

test("approvals are skipped, whatever way the node writes them", () => {
  const approval = "0x134692b230b9e1ffa39098904722134159652b09c5bc41d88d6698779d228ff";
  assert.ok(isIgnored([approval]));
  assert.ok(isIgnored(["0x0" + approval.slice(2).toUpperCase()]));
  assert.ok(!isIgnored([SELECTORS.Transfer]) && !isIgnored([]));
});

test("errors never show anything from .env", () => {
  const health = new Health({
    rpcUrl: "https://node.example/rpc/v0_9/abcdefghij0123456789",
    databaseUrl: "postgres://postgres.project:p%40ssw0rd-1@db.example:5432/postgres",
    controlSecret: "correct horse",
  });
  for (const text of [
    "connect failed https://node.example/rpc/v0_9/abcdefghij0123456789",
    "key abcdefghij0123456789 refused by node.example",
    'password authentication failed for user "postgres.project" p@ssw0rd-1 p%40ssw0rd-1',
    "getaddrinfo ENOTFOUND db.example, correct horse",
  ]) {
    assert.doesNotMatch(health.failed(new Error(text)), /example|abcdefghij|postgres\.project|ssw0rd|horse/);
  }
  assert.equal(
    health.failed(new Error('RPC: starknet_getEvents with params {\n  "filter": {\n    "a": 1\n  }\n}\n\n -32000: busy')),
    "RPC: starknet_getEvents -32000: busy",
  );
  assert.ok(health.failed("x".repeat(5000)).length <= 300);
});
