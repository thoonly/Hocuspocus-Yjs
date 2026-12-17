import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react()],
  // Yjs must be loaded exactly once or its constructor checks break.
  resolve: { dedupe: ["yjs", "react", "react-dom"] },
  // The server only allows this origin for POST /api/auth (see ALLOWED_ORIGINS).
  server: { port: 5173, strictPort: true },
});
