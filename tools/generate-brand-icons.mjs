// Generates the local Max Tune icon set from the canonical SVG. The ICO file
// embeds PNG images, which is valid modern ICO encoding and keeps alpha edges.
import fs from 'fs';
import path from 'path';
import sharp from 'sharp';

const root = process.cwd();
const svgPath = path.join(root, 'public', 'icons', 'maxtune-icon.svg');
const svg = fs.readFileSync(svgPath);

async function png(size, padding = 0) {
    const renderSize = Math.max(1, size - padding * 2);
    const image = await sharp(svg, { density: 384 }).resize(renderSize, renderSize, { fit: 'contain' }).png().toBuffer();
    if (!padding) return image;
    return sharp({
        create: { width: size, height: size, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } }
    })
        .composite([{ input: image, left: padding, top: padding }])
        .png()
        .toBuffer();
}

function makeIco(entries) {
    const header = Buffer.alloc(6);
    header.writeUInt16LE(0, 0);
    header.writeUInt16LE(1, 2);
    header.writeUInt16LE(entries.length, 4);
    const dir = Buffer.alloc(16 * entries.length);
    let offset = 6 + dir.length;
    entries.forEach((entry, index) => {
        const base = index * 16;
        dir.writeUInt8(entry.size >= 256 ? 0 : entry.size, base);
        dir.writeUInt8(entry.size >= 256 ? 0 : entry.size, base + 1);
        dir.writeUInt8(0, base + 2);
        dir.writeUInt8(0, base + 3);
        dir.writeUInt16LE(1, base + 4);
        dir.writeUInt16LE(32, base + 6);
        dir.writeUInt32LE(entry.data.length, base + 8);
        dir.writeUInt32LE(offset, base + 12);
        offset += entry.data.length;
    });
    return Buffer.concat([header, dir, ...entries.map((entry) => entry.data)]);
}

const sizes = [16, 32, 48, 64];
const icoEntries = [];
for (const size of sizes) icoEntries.push({ size, data: await png(size) });
fs.writeFileSync(path.join(root, 'app', 'favicon.ico'), makeIco(icoEntries));
fs.writeFileSync(path.join(root, 'app', 'icon.svg'), svg);
fs.writeFileSync(path.join(root, 'app', 'apple-icon.png'), await png(180, 10));
fs.writeFileSync(path.join(root, 'public', 'icons', 'maxtune-192.png'), await png(192));
fs.writeFileSync(path.join(root, 'public', 'icons', 'maxtune-512.png'), await png(512));
fs.writeFileSync(path.join(root, 'public', 'icons', 'maxtune-maskable-512.png'), await png(512));
console.log('generated Max Tune icon set');
