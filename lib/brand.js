// Server-side brand: the ONLY place server code reads the product name from. Browser code reads public/brand.js.
// BRAND_NAME / BRAND_SLUG in the environment override the defaults (the product's own name).
export const BRAND = { name: process.env.BRAND_NAME || 'Dex', slug: process.env.BRAND_SLUG || 'dex' };

/** BRAND.slug reduced to what is safe inside a file name / HTTP header (a-z, 0-9, dash). */
export const brandFileSlug = () => String(BRAND.slug).toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 40) || 'backup';
