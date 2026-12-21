import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const buildDir = path.resolve(__dirname, "..", "build");
const sizes = [16, 24, 32, 48, 64, 128, 256];

const images = sizes.map((size) => {
  const file = path.join(buildDir, `icon-${size}.png`);
  return { size, data: fs.readFileSync(file) };
});

const header = Buffer.alloc(6);
header.writeUInt16LE(0, 0); // reserved
header.writeUInt16LE(1, 2); // type: icon
header.writeUInt16LE(images.length, 4); // count

const entries = [];
let offset = 6 + images.length * 16;
for (const image of images) {
  const entry = Buffer.alloc(16);
  entry.writeUInt8(image.size >= 256 ? 0 : image.size, 0); // width
  entry.writeUInt8(image.size >= 256 ? 0 : image.size, 1); // height
  entry.writeUInt8(0, 2); // color count
  entry.writeUInt8(0, 3); // reserved
  entry.writeUInt16LE(1, 4); // planes
  entry.writeUInt16LE(32, 6); // bit count
  entry.writeUInt32LE(image.data.length, 8);
  entry.writeUInt32LE(offset, 12);
  entries.push(entry);
  offset += image.data.length;
}

const ico = Buffer.concat([header, ...entries, ...images.map((image) => image.data)]);
const outPath = path.join(buildDir, "icon.ico");
fs.writeFileSync(outPath, ico);
const uiAssetsDir = path.resolve(__dirname, "..", "ui", "assets");
fs.mkdirSync(uiAssetsDir, { recursive: true });
fs.writeFileSync(path.join(uiAssetsDir, "app-icon.ico"), ico);
console.log(`ICO yazıldı: ${outPath} ve ui/assets/app-icon.ico (${(ico.length / 1024).toFixed(1)} KB)`);
