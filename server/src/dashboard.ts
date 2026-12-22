/**
 * The metrics dashboard at `/`. The page holds no data: it reads `/metrics`, and asks for the admin
 * secret if the server wants it (in production). As with /docs, it runs no third-party script, and here the
 * Content-Security-Policy enforces that.
 */
import { readFileSync } from "node:fs";
import type { ServerResponse } from "node:http";

const FILES = new Map([
  ["/", { type: "text/html", file: "index.html" }],
  ["/dashboard/dashboard.css", { type: "text/css", file: "dashboard.css" }],
  ["/dashboard/dashboard.js", { type: "text/javascript", file: "dashboard.js" }],
]);

export const isDashboardPath = (pathname: string) => FILES.has(pathname);

export function sendDashboard(res: ServerResponse, pathname: string) {
  const { type, file } = FILES.get(pathname)!;
  const body = readFileSync(new URL(`./dashboard/${file}`, import.meta.url));
  res.writeHead(200, {
    "Content-Type": `${type}; charset=utf-8`,
    "Cache-Control": "no-cache",
    "Content-Security-Policy":
      "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(body);
}
