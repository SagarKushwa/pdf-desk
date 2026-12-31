// Settings for a test build that looks for updates on this computer instead of GitHub: node check/testbuild.mjs <version> <folder>
// With "github" as a third word it looks where the real program looks.
import fs from "fs"; const [version, output, where] = process.argv.slice(2), b = JSON.parse(fs.readFileSync("package.json", "utf8")).build;
fs.writeFileSync("check/testbuild.json", JSON.stringify({ ...b, compression: "store", directories: { ...b.directories, output }, extraMetadata: where ? { version } : { version, updateHosts: ["127.0.0.1"] }, publish: where ? b.publish : { provider: "generic", url: "http://127.0.0.1:8765" } }));
