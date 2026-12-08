// @ts-check
import { defineConfig } from 'astro/config';

import sitemap from '@astrojs/sitemap';
import tailwindcss from '@tailwindcss/vite';
import vercel from '@astrojs/vercel';

// https://astro.build/config
export default defineConfig({
  site: 'https://hasantechlab.com',
  adapter: vercel(),
  integrations: [
    sitemap({
      filter: (page) => page !== 'https://hasantechlab.com/sitemap.xml'
    })
  ],
  vite: {
    plugins: [tailwindcss()]
  }
});