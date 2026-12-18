import { defineConfig } from 'vite'
import tsconfigPaths from 'vite-tsconfig-paths'
import { tanstackStart } from '@tanstack/react-start/plugin/vite'
import { nitro } from 'nitro/vite'
import viteReact from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

export default defineConfig({
  plugins: [
    tsconfigPaths({ projects: ['./tsconfig.json'] }),
    tailwindcss(),
    tanstackStart(),
    // Cloudflare Workers Builds set WORKERS_CI=1; Vercel builds keep the Vercel preset
    nitro({ ...(process.env.WORKERS_CI ? { preset: 'cloudflare_module', cloudflare: { deployConfig: false, nodeCompat: true } } : {}), vercel: { functions: { regions: ['sin1'] } } } as any),
    viteReact(),
  ],
  // Browser files get a "-r2" tag in their names. On Dec 18 some browsers saved a "not found"
  // answer for a few files during a deploy and kept it (files are cached for a year), which
  // left the Products page stuck on "Loading the new version…". New names skip those saved answers.
  // Change the tag again if that ever happens.
  environments: {
    client: {
      build: {
        rollupOptions: {
          output: {
            entryFileNames: 'assets/[name]-[hash]-r2.js',
            chunkFileNames: 'assets/[name]-[hash]-r2.js',
            assetFileNames: 'assets/[name]-[hash]-r2[extname]',
          },
        },
      },
    },
  },
})
