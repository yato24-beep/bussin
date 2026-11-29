import { defineConfig } from 'vite';

export default defineConfig({
  base: './', // Host-agnostic relative asset paths for Cloudflare Pages, Vercel, GitHub Pages, Netlify
  server: {
    host: '0.0.0.0', // Listen on all network interfaces for LAN testing (phones on same Wi-Fi)
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://localhost:3001',
        changeOrigin: true
      },
      '/health': {
        target: 'http://localhost:3001',
        changeOrigin: true
      }
    }
  },
  preview: {
    host: '0.0.0.0',
    port: 4173,
    proxy: {
      '/api': {
        target: 'http://localhost:3001',
        changeOrigin: true
      },
      '/health': {
        target: 'http://localhost:3001',
        changeOrigin: true
      }
    }
  },
  optimizeDeps: {
    exclude: ['maplibre-gl']
  },
  build: {
    outDir: 'dist',
    assetsDir: 'assets',
    sourcemap: false,
    rollupOptions: {
      output: {
        manualChunks: {
          deckgl: ['@deck.gl/core', '@deck.gl/layers', '@deck.gl/google-maps', '@deck.gl/extensions'],
          googlemaps: ['@googlemaps/js-api-loader'],
          maplibre: ['maplibre-gl']
        }
      }
    }
  }
});
