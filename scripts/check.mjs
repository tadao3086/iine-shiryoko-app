// 公開前の確認: 画面と Worker と package.json の版番号がそろっているか、Worker が関数以外を export していないか
import { readFileSync } from "node:fs";
const html = readFileSync("public/index.html", "utf8");
const worker = readFileSync("src/worker.js", "utf8");
const pkg = JSON.parse(readFileSync("package.json", "utf8"));
const v1 = html.match(/const APP_VERSION="([^"]+)"/)?.[1];
const v2 = worker.match(/const VERSION = "([^"]+)"/)?.[1];
const v3 = JSON.parse(readFileSync("public/version.json", "utf8")).version;
const errs = [];
if (!v1 || v1 !== v2 || v1 !== v3 || v1 !== pkg.version) errs.push(`版番号がそろっていません: 画面=${v1} Worker=${v2} version.json=${v3} package.json=${pkg.version}`);
const exports = worker.match(/^export\s+(?!default\b).*/gm) || [];
if (exports.length) errs.push("Worker に default 以外の export があります: " + exports.join(" / "));
if (/claude\.use|window\.claude|\/_blob\//.test(html)) errs.push("画面に Claude のページ用の書き方が残っています");
if (errs.length) { console.error(errs.join("\n")); process.exit(1); }
console.log("check ok: v" + v1);
