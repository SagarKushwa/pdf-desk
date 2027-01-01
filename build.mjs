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
const sha=(re)=>crypto.createHash("sha256").update(h.match(re)[1]).digest("base64"),hash=sha(/<script type="module">([^]*?)<\/script>/),first=sha(/<script>([^]*?)<\/script>/);
put("/*CSP*/",`default-src 'none'; script-src 'sha256-${first}' 'sha256-${hash}' blob: 'wasm-unsafe-eval'; worker-src blob: 'self'; manifest-src 'self'; style-src 'unsafe-inline'; img-src data: blob: 'self'; font-src data:; connect-src 'none'; frame-src blob:; form-action 'none'; base-uri 'none'`);
fs.mkdirSync("dist",{recursive:true});fs.writeFileSync("dist/PDF Desk.html",h);fs.writeFileSync("index.html",h);
// For installing from the website: what the app is called and looks like, and the script that keeps a copy on the computer.
const NAME=h.match(/<title>(.*?)<\/title>/)[1],about=h.match(/<meta name="description" content="(.*?)"/)[1];
fs.writeFileSync("manifest.webmanifest",JSON.stringify({id:"./",name:NAME,short_name:NAME,description:about,start_url:"./",scope:"./",display:"standalone",background_color:"#dde4e4",theme_color:"#0b6350",lang:"en",categories:["productivity","utilities"],file_handlers:[{action:"./",accept:{"application/pdf":[".pdf"]},launch_type:"single-client"}],launch_handler:{client_mode:"focus-existing"},icons:[{src:"icons/icon-192.png",sizes:"192x192",type:"image/png"},{src:"icons/icon-512.png",sizes:"512x512",type:"image/png"},{src:"icons/maskable-512.png",sizes:"512x512",type:"image/png",purpose:"maskable"}]},null,2)+"\n");
const page=crypto.createHash("sha256").update(h).digest("hex"),version=JSON.parse(fs.readFileSync("package.json","utf8")).version;
fs.writeFileSync("sw.js",fs.readFileSync("src/sw.js","utf8").replace("/*VERSION*/",()=>version+"-"+page.slice(0,8)).replace("/*PAGE*/",()=>page));console.log((h.length/1e6).toFixed(1)+" MB");
