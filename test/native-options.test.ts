import assert from "node:assert/strict";
import { test } from "node:test";
import { providerSelection } from "../web/src/native-options.ts";

const unavailable = { id: "offline", disabled: "No native provider is available." };
const restricted = { id: "restricted", disabled: "Requires an existing connection." };
const available = { id: "eligible", models: true };

test("opening a new session keeps the ordinary default and an unavailable provider's own explanation", () => {
  assert.equal(providerSelection([]), "");
  assert.equal(providerSelection([unavailable, available]), "eligible");
  assert.equal(providerSelection([restricted, unavailable]), "restricted");
});

test("a recovery preview never selects a usable provider or starts its model lookup", () => {
  assert.equal(providerSelection([], ""), "");
  assert.equal(providerSelection([available], ""), "");
  assert.equal(providerSelection([available], "eligible"), "");
  assert.equal(providerSelection([available, unavailable], "no-longer-listed"), "");
  assert.equal(providerSelection([available, unavailable, restricted], "restricted"), "restricted");
  assert.equal(providerSelection([unavailable, restricted], ""), "offline");
});
