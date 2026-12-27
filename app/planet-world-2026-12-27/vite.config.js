import { defineConfig } from 'vite'

export default defineConfig({
  // three.js 本體約 600 kB，屬預期大小。
  build: { chunkSizeWarningLimit: 900 },
})
