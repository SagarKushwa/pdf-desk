// Settings for a test build that looks for updates on this computer instead of GitHub: node check/testbuild.mjs <version> <folder>
import fs from "fs"; const [version, output] = process.argv.slice(2), b = JSON.parse(fs.readFileSync("package.json", "utf8")).build;
fs.writeFileSync("check/testbuild.json", JSON.stringify({ ...b, compression: "store", directories: { ...b.directories, output }, extraMetadata: { version, updateHosts: ["127.0.0.1"] }, publish: { provider: "generic", url: "http://127.0.0.1:8765" } }));
