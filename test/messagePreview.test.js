import assert from "node:assert/strict";
import test from "node:test";
import { formatMessagePreviewText } from "../src/utils/messagePreview.js";

test("keeps single-line previews through 512 characters, including text longer than 120", () => {
  for (const length of [0, 121, 511, 512]) {
    const text = "a".repeat(length);
    assert.equal(formatMessagePreviewText(text), text);
  }
});

test("appends three dots only when the normalized preview exceeds 512 characters", () => {
  const prefix = "文".repeat(510);
  const input = ` \n${prefix}\t   \r\nx  `;
  assert.equal(formatMessagePreviewText(input), `${prefix} x`);
  assert.equal(formatMessagePreviewText(input.trimEnd() + "y"), `${prefix} x...`);
});

test("counts supplementary characters once and keeps the final surrogate pair intact", () => {
  const character = "\u{20000}";
  const prefix = "a".repeat(511) + character;
  assert.equal(formatMessagePreviewText(prefix), prefix);
  assert.equal(formatMessagePreviewText(prefix + "b"), `${prefix}...`);
  assert.equal(formatMessagePreviewText(character.repeat(300)), character.repeat(300));
  assert.equal(formatMessagePreviewText(character.repeat(100000)), `${character.repeat(512)}...`);
});
