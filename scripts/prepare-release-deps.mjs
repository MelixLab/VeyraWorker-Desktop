/**
 * 把运行时依赖准备到工程根的 release-deps/，供 tauri bundle 打包。
 *
 * 为什么不在 target 里搞：tauri.conf.json 的 bundle.resources 路径是相对
 * src-tauri/ 的，只能指向工程内真实存在的目录。打包时它会整个复制进
 * 安装包的 node_modules。
 *
 * 用法：node scripts/prepare-release-deps.mjs
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const staging = path.join(root, "release-deps");
const nodeTarget = path.join(root, "node.exe");

// ---------- 1. 依赖 ----------
if (fs.existsSync(staging)) fs.rmSync(staging, { recursive: true, force: true });
fs.mkdirSync(staging, { recursive: true });

// Reuse the same lockfile/store as the build. Hoist real package trees so the
// installed app never needs pnpm's virtual store or developer machine links.
for (const name of ['package.json','pnpm-lock.yaml']) fs.copyFileSync(path.join(root,name),path.join(staging,name));
execFileSync('pnpm',['install','--frozen-lockfile','--prod','--offline','--node-linker=hoisted'],{cwd:staging,stdio:'inherit',shell:true});

const installed = path.join(staging, "node_modules");
if (!fs.existsSync(installed)) {
  console.error("npm install 没有生成 node_modules");
  process.exit(1);
}

// tauri 要的是 release-deps 目录本身作为 node_modules 的内容，
// 这里把 node_modules 里的东西提到 release-deps 根下，避免多一层
const finalDir = path.join(root, "release-deps");
for (const entry of fs.readdirSync(installed)) {
  const from = path.join(installed, entry);
  const to = path.join(finalDir, entry);
  if (fs.existsSync(to)) fs.rmSync(to, { recursive: true, force: true });
  fs.renameSync(from, to);
}
fs.rmSync(installed, { recursive: true, force: true });

// ---------- 2. node.exe ----------
// Ship the exact Windows x64 engine used for preparation, not a guessed PATH binary.
if (process.platform !== 'win32' || process.arch !== 'x64' || Number(process.versions.node.split('.')[0]) < 24) throw Error('Package with Windows x64 Node 24+');
if (path.resolve(process.execPath) !== path.resolve(nodeTarget)) fs.copyFileSync(process.execPath,nodeTarget);
execFileSync(nodeTarget,['-e', "const db=new(require('node:sqlite').DatabaseSync)(':memory:');db.prepare('select 1').get();db.close();require('./release-deps/node-forge');require('./release-deps/koffi')"],{cwd:root,stdio:'inherit'});

function dirSize(dir) {
  let total = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) total += dirSize(p);
    else if (e.isFile()) total += fs.statSync(p).size;
  }
  return total;
}

console.log("");
console.log("release-deps 体积:", (dirSize(finalDir) / 1024 / 1024).toFixed(1), "MB");
console.log("验证关键包：");
for (const name of ["undici", "turndown", "pdfjs-dist", "jiti", "koffi", "smol-toml"]) {
  console.log(`  ${fs.existsSync(path.join(finalDir, name)) ? "OK  " : "MISS"} ${name}`);
}
