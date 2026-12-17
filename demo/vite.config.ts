import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react()],
  // Yjs must be loaded exactly once or its constructor checks break.
  resolve: { dedupe: ["yjs", "react", "react-dom"] },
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
});
