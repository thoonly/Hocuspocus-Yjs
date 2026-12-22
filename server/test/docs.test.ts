/** Swagger UI and the OpenAPI description it shows. */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { createCollabServer } from "../src/server.ts";

let server: ReturnType<typeof createCollabServer>;
let httpUrl: string;

async function start(apiDocs: boolean) {
  server = createCollabServer({ port: 0, dbPath: ":memory:", quiet: true, stopOnSignals: false, apiDocs });
  await server.listen();
  httpUrl = `http://127.0.0.1:${server.address.port}`;
}

describe("API docs", () => {
  before(() => start(true));
  after(async () => {
    await server.destroy();
  });

  it("serves the page and everything it loads", async () => {
    const page = await (await fetch(`${httpUrl}/docs`)).text();
    const assets = [...page.matchAll(/(?:src|href)="([^"]+)"/g)].map((m) => m[1]!);
    assert.equal(assets.length, 3);
    for (const asset of [...assets, "/openapi.json"]) {
      const res = await fetch(`${httpUrl}${asset}`);
      assert.equal(res.status, 200, asset);
      assert.ok((await res.arrayBuffer()).byteLength > 0, asset);
    }
  });

  it("describes every route", async () => {
    const spec = (await (await fetch(`${httpUrl}/openapi.json`)).json()) as {
      paths: Record<string, Record<string, unknown>>;
    };
    const operations = Object.entries(spec.paths).flatMap(([route, item]) =>
      Object.keys(item)
        .filter((key) => key !== "parameters")
        .map((method) => `${method.toUpperCase()} ${route}`),
    );
    assert.deepEqual(operations.sort(), [
      "DELETE /api/rooms/{roomId}",
      "GET /api/rooms",
      "GET /api/rooms/{roomId}",
      "GET /api/rooms/{roomId}/storage",
      "GET /api/users",
      "GET /health",
      "GET /metrics",
      "PATCH /api/rooms/{roomId}",
      "POST /api/auth",
      "POST /api/identify",
      "POST /api/rooms/{roomId}/storage",
      "POST /api/users/demo",
      "PUT /api/rooms/{roomId}",
    ]);
  });
});

describe("API docs turned off", () => {
  before(() => start(false));
  after(async () => {
    await server.destroy();
  });

  it("leaves /docs and /openapi.json to Hocuspocus", async () => {
    for (const route of ["/docs", "/openapi.json"]) {
      const body = await (await fetch(`${httpUrl}${route}`)).text();
      assert.doesNotMatch(body, /swagger|openapi/i, route);
    }
  });
});
