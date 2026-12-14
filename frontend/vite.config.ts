import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { defineConfig } from 'vitest/config'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), tailwindcss()],
  test: {
    // Web Crypto (crypto.subtle) is available natively in Node >= 18.
    environment: 'node',
    include: ['src/**/*.test.ts'],
  },
})
