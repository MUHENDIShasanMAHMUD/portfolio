import { getCollection } from 'astro:content';
import type { APIRoute } from 'astro';

export const prerender = true;

export const GET: APIRoute = async ({ site }) => {
  if (!site) {
    throw new Error('Astro site URL is required to generate sitemap.xml.');
  }

  const articles = await getCollection('articles');
  const urls = [
    new URL('/', site),
    new URL('/esp32-s3/', site),
    ...articles.map((article) =>
      new URL(`/articles/${encodeURIComponent(article.id)}/`, site)
    )
  ];

  const entries = urls.map((url) => `  <url><loc>${url.href}</loc></url>`).join('\n');
  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${entries}\n</urlset>\n`;

  return new Response(xml, {
    headers: {
      'Content-Type': 'application/xml; charset=utf-8'
    }
  });
};
