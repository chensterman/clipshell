import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const api = process.env.CLIP_PREVIEW_API ?? "http://127.0.0.1:4731";

export default defineConfig({
  plugins: [react()],
  server: {
    host: "127.0.0.1",
    port: Number(process.env.CLIP_PREVIEW_PORT ?? 5174),
    strictPort: true,
    proxy: {
      "/api": api,
      "/media": api,
      "/stills": api,
      "/renders": api,
    },
  },
});
