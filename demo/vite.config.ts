import react from "@vitejs/plugin-react";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

// `vite --mode react18` runs the demo against React 18 from compat/react18
// (install it with `npm run setup:react18` at the repo root).
const REACT18_DIR = fileURLToPath(new URL("../compat/react18/node_modules/", import.meta.url));

export default defineConfig(({ mode }) => {
  const react18 = mode === "react18";
  if (react18 && !existsSync(`${REACT18_DIR}react-dom`)) {
    throw new Error("React 18 is not installed in compat/react18. Run `npm run setup:react18` at the repo root first.");
  }
  return {
    plugins: [react()],
    resolve: {
      // Yjs must be loaded exactly once or its constructor checks break.
      dedupe: ["yjs", "react", "react-dom"],
      // react, react/*, react-dom, react-dom/* → the React 18 copies.
      alias: react18 ? [{ find: /^react(-dom)?(\/.*)?$/, replacement: `${REACT18_DIR}react$1$2` }] : [],
    },
    // Separate pre-bundle cache so React 18 and 19 deps never mix.
    cacheDir: react18 ? "node_modules/.vite-react18" : undefined,
    // The server only allows this origin for POST /api/auth (see ALLOWED_ORIGINS).
    server: { port: 5173, strictPort: true },
    // Pages: the SDK demo (/), the drawing canvas (/canvas.html) and the plain
    // @hocuspocus/provider-react example (/example.html).
    build: {
      rolldownOptions: {
        input: {
          main: fileURLToPath(new URL("index.html", import.meta.url)),
          canvas: fileURLToPath(new URL("canvas.html", import.meta.url)),
          example: fileURLToPath(new URL("example.html", import.meta.url)),
        },
      },
    },
  };
});
