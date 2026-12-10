// Build a representative local stress fixture without editing the source .pose.
const { readFileSync, writeFileSync } = require("node:fs");
const [inputPath, countText, output] = process.argv.slice(2);
const count = Number(countText);
if (!inputPath || !output || !Number.isInteger(count) || count < 2) {
  throw new Error("Usage: node make-video-pose-prefix.cjs in.pose frames out.pose");
}
const buffer = readFileSync(inputPath);
const header = Buffer.from(`# Frame: frame_${String(count).padStart(12, "0")}_`);
const end = buffer.indexOf(header);
if (end < 1 || buffer[end - 1] !== 10) throw new Error("Could not find the requested frame boundary");
writeFileSync(output, buffer.subarray(0, end), { flag: "wx" });
