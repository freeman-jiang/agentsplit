import path from 'node:path'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

export default defineConfig({
  root: path.resolve(import.meta.dirname, '..'),
  resolve: { tsconfigPaths: true },
  build: { rolldownOptions: { input: path.resolve(import.meta.dirname, 'index.html') } },
  plugins: [react(), tailwindcss()],
})
