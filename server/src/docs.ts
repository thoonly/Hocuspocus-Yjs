/**
 * Swagger UI for the HTTP API:
 *
 * - `GET /docs` -> the page
 * - `GET /openapi.json` -> the description it shows
 *
 * The UI's assets come from the installed `swagger-ui-dist` package, not a CDN: the page is
 * where someone pastes the admin secret, so it runs no third-party host's script.
 */
import { readFileSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { createRequire } from "node:module";
import { openApiDocument } from "./openapi.ts";

const require = createRequire(import.meta.url);

const PAGE = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Collab server API</title>
  <link rel="stylesheet" href="/docs/swagger-ui.css">
</head>
<body>
  <div id="swagger-ui"></div>
  <script src="/docs/swagger-ui-bundle.js"></script>
  <script src="/docs/init.js"></script>
</body>
</html>`;

// `validatorUrl: null` stops the UI sending the description to swagger.io's validator.
const INIT = `SwaggerUIBundle({ url: "/openapi.json", dom_id: "#swagger-ui", validatorUrl: null });`;

const asset = (name: string) => () => readFileSync(require.resolve(`swagger-ui-dist/${name}`));

const FILES = new Map<string, { type: string; body: () => string | Buffer }>([
  ["/docs", { type: "text/html", body: () => PAGE }],
  ["/docs/", { type: "text/html", body: () => PAGE }],
  ["/docs/init.js", { type: "text/javascript", body: () => INIT }],
  ["/docs/swagger-ui.css", { type: "text/css", body: asset("swagger-ui.css") }],
  ["/docs/swagger-ui-bundle.js", { type: "text/javascript", body: asset("swagger-ui-bundle.js") }],
  ["/openapi.json", { type: "application/json", body: () => JSON.stringify(openApiDocument) }],
]);

export const isDocsPath = (pathname: string) => FILES.has(pathname);

export function sendDocs(res: ServerResponse, pathname: string) {
  const file = FILES.get(pathname)!;
  const body = file.body();
  res.writeHead(200, { "Content-Type": `${file.type}; charset=utf-8`, "Cache-Control": "no-cache" });
  res.end(body);
}
