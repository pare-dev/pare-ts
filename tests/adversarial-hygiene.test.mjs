import assert from "node:assert/strict";
import test from "node:test";
import ts from "typescript";
import { defaultConfig } from "../dist/config.js";
import { evaluateHygieneRules } from "../dist/hygiene.js";

function evalTestCode(code, file = "tests/adv.test.ts") {
  const sf = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true);
  return evaluateHygieneRules(file, sf, defaultConfig().rules.hygiene);
}

test("adversarial hygiene: chained expect, bare expect in try/arrow, assert.ok(false) vs true", () => {
  const code = `
import assert from "node:assert/strict";

test("chained resolves", async () => {
  await expect(Promise.resolve(1)).resolves.not.toBe(2);
});

test("bare expect in try", () => {
  try {
    expect(42);
  } catch (e) {
    console.log(e);
  }
});

test("bare expect in arrow", () => {
  const run = () => expect(42);
  run();
});

test("assert ok false vs true", () => {
  assert.ok(false);
  assert.ok(true);
});
`;
  const diags = evalTestCode(code);
  const assertionless = diags.filter((d) => d.rule_id === "hygiene/assertionless-test");
  assert.equal(assertionless.length, 2);
  assert.equal(diags.filter((d) => d.rule_id === "hygiene/tautological-check").length, 1);
  assert.equal(diags.filter((d) => d.rule_id === "test/ignored-error").length, 0);
});

test("adversarial hygiene: dead if(false) tautology emits both rules, plus catch/async catch forms", () => {
  const code = `
test("dead tautology", () => {
  if (false) {
    expect(x).toBe(x);
  }
});

test("catch forms", async () => {
  try { a(); } catch {}
  try { a(); } catch (err) { console.log(err); }
  try { a(); } catch (unused) { console.log("nope"); }
  await Promise.reject(1).catch(() => {});
  await Promise.reject(1).catch(async () => {});
  expect(got).toEqual(want);
});
`;
  const diags = evalTestCode(code);
  assert.equal(diags.filter((d) => d.rule_id === "hygiene/assertionless-test").length, 1);
  assert.ok(diags.some((d) => d.rule_id === "hygiene/tautological-check"));
  assert.equal(diags.filter((d) => d.rule_id === "test/ignored-error").length, 4);
});

test("adversarial hygiene: modern TS syntax (generics, decorators, satisfies, as const, template types, unicode)", () => {
  const code = `
type EventName<T extends string> = \`on\${Capitalize<T>}\`;
function sealed<T extends { new (...args: any[]): {} }>(ctor: T) { return ctor; }

@sealed
export class Widget<T extends Record<string, unknown>> {
  readonly cfg = { mode: "fast", αβγ: 1 } as const satisfies Record<string, unknown>;
  render<K extends keyof T>(key: K, _ev: EventName<"click">): T[K] | undefined {
    // unicode comment: café 日本語
    return undefined;
  }
}
`;
  const diags = evalTestCode(code, "src/widget.ts");
  assert.equal(diags.length, 0);
});
