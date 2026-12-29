import assert from "node:assert/strict";
import test from "node:test";

import {
  filterConnections,
  filterMessages,
} from "../src/utils/filterUtils.js";

test("filters SSE text alongside lifecycle events without data", () => {
  const connection = { type: "connection", protocol: "sse", direction: "system", timestamp: 1 };
  const open = { ...connection, type: "open", timestamp: 2 };
  const message = { type: "message", protocol: "sse", direction: "incoming", data: "Hello", timestamp: 3 };
  const events = [connection, open, message];

  assert.deepEqual(filterMessages(events, { text: "h" }), [message]);
  assert.deepEqual(filterMessages(events, { text: "h", invert: true }), [open, connection]);
  assert.deepEqual(filterMessages(events, { text: "   " }), [message, open, connection]);
  assert.deepEqual(filterMessages(events, { text: "/undefined/" }), []);
});

test("only searches raw text, distinguishing empty strings from non-text payloads", () => {
  const empty = { data: "", direction: "incoming", timestamp: 1 };
  const binary = { data: new Uint8Array([65]), direction: "incoming", timestamp: 2 };
  const missing = { data: null, direction: "incoming", timestamp: 3 };
  const object = { data: {}, direction: "outgoing", timestamp: 4 };
  const events = [empty, binary, missing, object];

  assert.deepEqual(filterMessages(events, { text: "a" }), []);
  assert.deepEqual(filterMessages(events, { text: "/^$/" }), [empty]);
  assert.deepEqual(filterMessages(events, { text: "/.*/", direction: "incoming", invert: true }), [missing, binary]);
});

test("evaluates a global regular expression independently for every message", () => {
  const first = { data: "hello", direction: "incoming", timestamp: 1 };
  const second = { ...first, timestamp: 2 };

  assert.deepEqual(filterMessages([first, second], { text: "/hello/g" }), [second, first]);
});

test("filters messages with a regular expression", () => {
  const messages = [
    { data: "hello websocket", direction: "incoming", timestamp: 1 },
    { data: "plain text", direction: "incoming", timestamp: 2 },
  ];

  const result = filterMessages(messages, { text: "/websocket/i" });

  assert.deepEqual(result, [messages[0]]);
});

test("evaluates a global regular expression independently for every connection", () => {
  const connections = [
    { id: "first", url: "wss://example.test/socket" },
    { id: "second", url: "wss://example.test/socket" },
  ];

  const result = filterConnections(connections, { text: "/example/g" });

  assert.deepEqual(result, connections);
});

test("evaluates a sticky regular expression independently for every connection", () => {
  const connections = [
    { id: "first", url: "wss://example.test/socket" },
    { id: "second", url: "wss://example.test/socket" },
  ];

  const result = filterConnections(connections, { text: "/wss/y" });

  assert.deepEqual(result, connections);
});
