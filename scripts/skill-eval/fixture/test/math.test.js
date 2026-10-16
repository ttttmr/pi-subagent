import test from "node:test";
import assert from "node:assert/strict";
import { sum, average } from "../src/math.js";

test("sum", () => assert.equal(sum([1, 2, 3]), 6));
test("average", () => assert.equal(average([2, 4, 6]), 4));
