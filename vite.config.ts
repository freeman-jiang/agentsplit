import tailwindcss from '@tailwindcss/vite'
import { tanstackRouter } from '@tanstack/router-plugin/vite'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'
import pdfjs from './node_modules/pdfjs-dist/package.json' with { type: 'json' }
import { SERVER_PATHS } from './src/shared/paths'

/**
 * Vite's own names, but for two kinds of PDF.js files (src/client/components/pdf-preview.tsx).
 * PDF.js asks for its image decoders and character maps by name, so they keep it, in a folder
 * of their version, because browsers keep everything under /assets/ for a year. Its worker is
 * named .js, which the server and the CDN know as a script, not .mjs.
 */
function assetFileNames(asset: { originalFileNames: readonly string[] }): string {
  const file = asset.originalFileNames[0] ?? ''
  if (/pdfjs-dist\/(wasm|cmaps)\//.test(file)) return `assets/pdfjs-${pdfjs.version}/[name][extname]`
  return `assets/[name]-[hash]${file.endsWith('.mjs') ? '.js' : '[extname]'}`
}

// The dev server serves the client and sends the server's paths to
// `bun run dev:server` (src/server/main/server.ts) on API_PORT.
export default defineConfig(({ command }) => {
  const apiPort = process.env['API_PORT']
  if (command === 'serve' && !apiPort) throw new Error('Set API_PORT to the port of `bun run dev:server`')
  const api = `http://127.0.0.1:${apiPort}`
  return {
    resolve: { tsconfigPaths: true },
    plugins: [
      tanstackRouter({
        target: 'react',
        routesDirectory: './src/client/routes',
        generatedRouteTree: './src/client/routeTree.gen.ts',
        autoCodeSplitting: true,
        // Keep the `/` route shell and above-the-fold hero in the entry bundle so
        // signed-out visitors render without a post-session chunk round trip; Dashboard
        // and below-the-fold landing sections remain lazy-loaded from index.tsx.
        codeSplittingOptions: {
          splitBehavior: ({ routeId }) => (routeId === '/' ? [] : undefined),
        },
      }),
      react(),
      tailwindcss(),
    ],
    build: { outDir: 'dist/client', emptyOutDir: true, rolldownOptions: { output: { assetFileNames } } },
    server: { proxy: Object.fromEntries([...SERVER_PATHS, '/reviewer-sign-in'].map((path) => [path, { target: api, xfwd: true }])) },
  }
})
