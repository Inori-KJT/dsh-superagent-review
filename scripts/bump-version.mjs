#!/usr/bin/env node
/**
 * 发版前同步版本号：package.json（本仓版本只此一处；lib/ 不入库，
 * pnpm-lock.yaml 也不含根包版本）。
 *
 * 用法：npm run bump -- <版本>     例：npm run bump -- 0.1.1（v 前缀可有可无）
 *
 * 只改文件、不提交；提交并推送后，发行页「编译发行」的 RELEASE_TAG 一致性校验
 * （scripts/build.sh）才会通过。
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

function die(msg) {
  console.error("[bump] " + msg);
  process.exit(1);
}

const here = join(dirname(fileURLToPath(import.meta.url)), "..");

const arg = process.argv[2];
if (!arg) die("用法：npm run bump -- <版本>   例：npm run bump -- 0.1.1");
const version = arg.replace(/^v/, "");
if (!/^\d+\.\d+\.\d+$/.test(version)) die("版本号必须是 semver（如 0.1.1），收到：" + arg);

const pkgPath = join(here, "package.json");
const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
if (pkg.version === version) die("package.json 版本已是 " + version + "，无需 bump");
pkg.version = version;
writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n");
console.log("[bump] package.json version -> " + version);

console.log("[bump] 完成。提交并推送后再到发行页构建：");
console.log("  git add package.json");
console.log('  git commit -m "发布 v' + version + '：<摘要>" && git push');
