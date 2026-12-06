import { expect, test } from "bun:test";
import { parse } from "../src/core/args";
import { buttons, pairs, sendBody } from "../src/apps/notify";

const spec = { bool: ["silent", "wait", "all"], multi: ["tag", "to", "var", "button"], alias: { m: "message", s: "severity" } };
test("notify send: flags → the API body, unset ones left out", () => {
  const p = parse(["send", "Deploy done", "-m", "v2 is live", "-s", "low", "--tag", "prod", "--tag", "api", "--to", "Ops", "--var", "v=2", "--button", "Run=https://ci.example/1?a=b", "--silent", "--key", "dep-1"], spec);
  expect(sendBody(p)).toEqual({ title: "Deploy done", body: "v2 is live", severity: "low", tags: ["prod", "api"], destinations: ["Ops"], variables: { v: "2" },
    actions: [{ label: "Run", url: "https://ci.example/1?a=b" }], silent: true, idempotencyKey: "dep-1" });
});
test("notify send: a template needs no title", () => expect(sendBody(parse(["send", "--template", "deploy", "--var", "service=api"], spec))).toEqual({ template: "deploy", variables: { service: "api" } }));
test("notify send: nothing to send is a usage error", () => expect(() => sendBody(parse(["send"], spec))).toThrow(/vall notify send/));
test("pairs keeps = in values; refuses a missing name", () => {
  expect(pairs(["a=b=c", "x="], "--var")).toEqual({ a: "b=c", x: "" });
  expect(() => pairs(["=1"], "--var")).toThrow(/name=value/);
});
test("buttons split at the url; labels may contain =", () => {
  expect(buttons(["a=b=https://x.example/?q=1"])).toEqual([{ label: "a=b", url: "https://x.example/?q=1" }]);
  expect(() => buttons(["Label=ftp://x"])).toThrow(/Label=https/);
});
