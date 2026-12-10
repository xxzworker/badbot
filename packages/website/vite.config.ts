import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  // Relative asset URLs: the same build works at a domain root and under a GitHub Pages subpath.
  base: "./",
  plugins: [react()],
  server: { port: 3000, host: true },
});
