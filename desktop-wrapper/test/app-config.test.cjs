const test = require("node:test");
const assert = require("node:assert/strict");
const { APP_ENVIRONMENT_ID, APP_URL, APP_ORIGIN, resolveAppUrl } = require("../app-config.cjs");

test("desktop EXE is isolated to the official MobFlow PDV Production environment", () => {
  assert.equal(APP_ENVIRONMENT_ID, "mobflow-pdv-production");
  assert.equal(APP_URL, "https://mobflow-pdv-production.vercel.app/");
  assert.equal(APP_ORIGIN, "https://mobflow-pdv-production.vercel.app");
});

test("desktop app URL can be normalized from the official Production domain", () => {
  assert.equal(resolveAppUrl("https://mobflow-pdv-production.vercel.app/path?q=1#x"), "https://mobflow-pdv-production.vercel.app/path/");
});

test("desktop app refuses insecure, Preview, legacy, or unrelated URLs", () => {
  assert.throws(() => resolveAppUrl("http://mobflow-pdv-production.vercel.app"), /HTTPS/);
  assert.throws(() => resolveAppUrl("https://mobflow-pdv-gestao.vercel.app"), /Production oficial/);
  assert.throws(() => resolveAppUrl("https://example-preview.vercel.app"), /Production oficial/);
  assert.throws(() => resolveAppUrl("https://example.com"), /Production oficial/);
});
