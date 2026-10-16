import test from "node:test";
import assert from "node:assert/strict";
import { slugify } from "../src/strings.js";

test("slugify", () => assert.equal(slugify(" Hello World "), "hello-world"));
