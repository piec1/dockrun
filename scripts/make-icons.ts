// Renders the home-screen icon: charcoal rounded square with a white "dr".
import sharp from 'sharp';

const svg = (size: number, rounded: boolean) => `
<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 512 512">
  <rect width="512" height="512" rx="${rounded ? 112 : 0}" fill="#1f1f1f"/>
  <text x="256" y="318" text-anchor="middle" font-family="Helvetica Neue, Helvetica, Arial, sans-serif"
        font-weight="700" font-size="220" letter-spacing="-8" fill="#ffffff">dr</text>
</svg>`;

// iOS rounds corners itself, so the apple-touch icon is a full square.
await sharp(Buffer.from(svg(180, false))).png().toFile('public/icon-180.png');
await sharp(Buffer.from(svg(192, true))).png().toFile('public/icon-192.png');
await sharp(Buffer.from(svg(512, true))).png().toFile('public/icon-512.png');
console.log('icons written');
