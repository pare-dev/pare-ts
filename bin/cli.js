#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes("--version") || args.includes("-V")) {
  console.log("pare-ts 0.0.1");
  process.exit(0);
}
console.log("pare-ts 0.0.1 (spec stub — see https://github.com/pare-dev/pare-spec)");
