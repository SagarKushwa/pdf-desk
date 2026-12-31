import esbuild from "esbuild"; import fs from "fs"; import zlib from "zlib"; import crypto from "crypto"; import {openStack} from "./openstack.mjs";
const gz=(b)=>zlib.gzipSync(b,{level:9}).toString("base64");
const w=await esbuild.build({entryPoints:["src/worker.js"],bundle:true,format:"esm",minify:true,write:false,target:"es2022",external:["node:fs","module","fs","path"],define:{"process":"undefined"}});
const m=await esbuild.build({entryPoints:["src/main.js"],bundle:true,format:"esm",minify:false,write:false,target:"es2022"});
const F=[["Dancing Script","dancing-script"],["Great Vibes","great-vibes"],["Caveat","caveat"],["Homemade Apple","homemade-apple"]];
const css=F.map(([n,f])=>`@font-face{font-family:"${n}";src:url(data:font/woff2;base64,${fs.readFileSync(`node_modules/@fontsource/${f}/files/${f}-latin-400-normal.woff2`).toString("base64")}) format("woff2")}`).join("")+fs.readFileSync("src/style.css","utf8");
let h=fs.readFileSync("src/index.html","utf8");
const put=(k,v)=>{h=h.replace(k,()=>v)};
put("/*CSS*/",css);put("/*JS*/",m.outputFiles[0].text.replace(/<\/script/g,"<\\/script"));put("/*WORKER*/",gz(Buffer.from(w.outputFiles[0].contents)));put("/*WASM*/",gz(openStack(fs.readFileSync("node_modules/mupdf/dist/mupdf-wasm.wasm"))));
// The page may run only its own script and may not talk to any server, so nothing can send a PDF away.
const own=h.match(/<script type="module">([^]*?)<\/script>/)[1],hash=crypto.createHash("sha256").update(own).digest("base64");
put("/*CSP*/",`default-src 'none'; script-src 'sha256-${hash}' blob: 'wasm-unsafe-eval'; worker-src blob:; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'`);
fs.mkdirSync("dist",{recursive:true});fs.writeFileSync("dist/PDF Desk.html",h);fs.writeFileSync("index.html",h);console.log((h.length/1e6).toFixed(1)+" MB");
