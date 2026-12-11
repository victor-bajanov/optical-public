// GET /__local/vars body: the Workers settings API shape, as
// bin/_smoke_lib.py fetch_local_vars parses it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { settingsApiBody } from "../vars.mjs";

test("plain-text vars, then secrets listed without a value", () => {
  const body = settingsApiBody({ vars: { B: "2", A: "1", J: { k: 1 } }, secretNames: ["TOKEN_HASH_PEPPER"] });
  assert.equal(body.success, true);
  assert.deepEqual(body.errors, []);
  assert.deepEqual(body.result.bindings, [
    { type: "plain_text", name: "A", text: "1" },
    { type: "plain_text", name: "B", text: "2" },
    { type: "json", name: "J", json: { k: 1 } },
    { type: "secret_text", name: "TOKEN_HASH_PEPPER" },
  ]);
  assert.equal(JSON.stringify(body).includes("text\":\"secret"), false);
});
