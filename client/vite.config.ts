import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// Keep the /api proxy pointed at whatever PORT the server's .env declares
function serverPort(): number {
  try {
    const env = readFileSync(resolve(__dirname, '../server/.env'), 'utf8')
    const match = env.match(/^\s*PORT\s*=\s*(\d+)/m)
    if (match) return Number(match[1])
  } catch {
    // no .env yet — fall through to default
  }
  return 3001
}

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      '/api': `http://localhost:${serverPort()}`,
    },
  },
})
