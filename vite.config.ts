import { defineConfig } from 'vite'

export default defineConfig({
  build: {
    target: 'es2022', // top-level await (used for waitForEvenAppBridge)
  },
  server: {
    port: 5173,
    proxy: {
      '/api': 'http://localhost:8787',
    },
  },
})
