import react from '@vitejs/plugin-react'
import { defineConfig, searchForWorkspaceRoot } from 'vite'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  server: {
    fs: {
      // The map's vocabulary and the facet engine are one file shared with the server
      // (functions/src/facets.ts, which imports nothing); the dev server may serve that directory.
      allow: [searchForWorkspaceRoot(process.cwd()), '../functions/src'],
    },
  },
})
