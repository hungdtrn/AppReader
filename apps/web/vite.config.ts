import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// The same build is served in the browser and inside the Tauri desktop shell.
export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  server: { port: 5173, strictPort: true },
  envPrefix: ["VITE_", "TAURI_ENV_"],
  build: { target: "es2022", sourcemap: true },
});
