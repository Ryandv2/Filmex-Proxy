import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  build: { outDir: 'dist', emptyOutDir: true },
  server: {
    port: 5173,
    // En desarrollo, las llamadas /api van al backend Flask local
    proxy: { '/api': 'http://localhost:5000' },
  },
});
