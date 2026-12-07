#!/usr/bin/env bash
# dsh-superagent-prototype 仓内构建脚本（仿 tokens-worktable/scripts/build.sh）：供 PR 检视台
# （projects/codereview）「编译发行」页选用，也可本机直接执行。
# 契约：页面包装脚本已浅克隆所选分支，并在克隆出的仓库根目录以 bash 执行本脚本（cwd=仓库根，
# 配置构建容器时挂载到 /mnt/repo 执行，契约相同）；注入环境变量（本脚本均有就地默认，单独运行亦可）：
#   GIT_BRANCH    待构建分支（回显；版本号自动 bump 时作为回推目标分支）
#   RELEASE_TAG / RELEASE_NAME  本次发行的 Tag 与发行版名称
#   BUILD_CMD     可选自定义构建命令（非空时替代默认的 pnpm build）
#   SKIP_VERSION_CHECK=1  跳过 RELEASE_TAG 与仓内版本的一致性处理（不自动 bump，按仓内版本构建）
#   BUMP_GIT_NAME / BUMP_GIT_EMAIL  自动 bump 回推提交的作者署名（有就地默认）
#   GIT_PUSH_RETRIES  版本 bump 回推失败时的最大尝试次数（默认 3，递增退避）
#   SKIP_TESTS=1  跳过测试；FULL_TESTS=1 改跑完整测试（pnpm typecheck + pnpm test）
# 行为：版本一致性处理（本仓版本只在 package.json 一处；RELEASE_TAG（vX.Y.Z[rcN|.postN|.devN]）
#   版本段与仓内不一致时经 scripts/bump-version.mjs 自动 bump 版本号，测试通过后提交
#   版本文件并回推 GIT_BRANCH（克隆凭据需有推送权限，否则该步报错）->
#   依赖就绪（node_modules 缺失时 pnpm install --frozen-lockfile）-> 构建 ->
#   node --check 产物语法校验 -> 测试 ->（有自动 bump 则提交回推）->
#   pnpm pack 打包为 dist/dsh-superagent-<版本>.tgz。
# 产物文件名带版本号：对应概览页「版本检测与一键更新」优先选取的资产名（dsh-superagent-<版本>.tgz，
# 见 src/app/updates.ts 的 assetFor；固定名 dsh-superagent.tgz 仅是其回退）。发行页「产物路径」
# 配置 dist/*.tgz 即可把安装包上传为发行版附件。
# 工具链：本仓用 pnpm（packageManager 声明）；PATH 无 pnpm 时自动改用 corepack pnpm 拉起。
set -eu
fail(){ echo "✗ $*" >&2; exit 1; }

command -v node >/dev/null 2>&1 || fail "未找到 node（构建目标 node22，请使用 Node >= 22 的环境/镜像）"
nodeMajor=$(node -p 'process.versions.node.split(".")[0]')
[ "$nodeMajor" -ge 22 ] 2>/dev/null || fail "Node 版本过低（$(node -v)）：本仓 engines 要求 Node >= 22.19"
[ -f package.json ] && [ -f pnpm-lock.yaml ] || fail "请在 dsh-superagent-prototype 仓库根目录执行本脚本"

# —— pnpm 解析：优先 PATH 里的 pnpm，缺失时用 corepack 按 packageManager 声明拉起 ——
if command -v pnpm >/dev/null 2>&1; then
  pnpm_run(){ pnpm "$@"; }
  pnpmLabel=$(pnpm -v 2>/dev/null || echo unknown)
elif command -v corepack >/dev/null 2>&1; then
  pnpm_run(){ corepack pnpm "$@"; }
  pnpmLabel="corepack $(corepack --version 2>/dev/null || echo unknown)"
else
  fail "未找到 pnpm（亦无 corepack）：本仓用 pnpm 构建，请安装 pnpm 或 Node 自带的 corepack"
fi

echo "→ dsh-superagent-prototype 编译发行构建（分支 ${GIT_BRANCH:-未知}，Tag ${RELEASE_TAG:-未指定}，Node $(node -v)，pnpm $pnpmLabel）"

# —— 版本一致性：本仓版本只在 package.json 一处；RELEASE_TAG 版本段与仓内不一致时自动 bump
#    版本号，测试通过后随版本文件提交回推发行分支 ——
pkgVer=$(node -p 'JSON.parse(require("fs").readFileSync("package.json","utf8")).version')
bumpedFrom=""
if [ -n "${RELEASE_TAG:-}" ]; then
  tagVer=$(printf '%s' "$RELEASE_TAG" | sed -E 's/^v?([0-9]+\.[0-9]+\.[0-9]+).*/\1/')
  if [ "$tagVer" = "$pkgVer" ]; then
    echo "✓ 版本一致：$RELEASE_TAG ↔ $pkgVer"
  elif [ "${SKIP_VERSION_CHECK:-}" = "1" ]; then
    echo "… SKIP_VERSION_CHECK=1，跳过版本一致性处理（$RELEASE_TAG ↔ 仓内 $pkgVer），按仓内版本构建"
  else
    echo "→ RELEASE_TAG（$RELEASE_TAG → $tagVer）与仓内版本（$pkgVer）不一致：自动 bump 版本号 → $tagVer"
    node scripts/bump-version.mjs "$tagVer" || fail "自动 bump 版本号失败（scripts/bump-version.mjs）"
    bumpedFrom="$pkgVer"
    pkgVer="$tagVer"
  fi
fi

# —— 依赖：浅克隆不带 node_modules，缺失时按 lockfile 精确安装 ——
if [ -x node_modules/.bin/tsdown ]; then
  echo "… 依赖已就绪（node_modules 可用），跳过 pnpm install"
else
  echo "→ 安装依赖：pnpm install --frozen-lockfile …"
  pnpm_run install --frozen-lockfile || fail "pnpm install 失败（检查网络 / NPM 镜像源，可经设置页「附加环境变量」注入 npm_config_registry）"
fi

# —— 构建：默认 pnpm build（tsdown -> lib/）；注入 BUILD_CMD 时改跑自定义命令 ——
if [ -n "${BUILD_CMD:-}" ]; then
  echo "→ 执行自定义构建命令：${BUILD_CMD}"
  bash -c "${BUILD_CMD}" || fail "构建命令执行失败（退出码 $?）"
else
  echo "→ 构建：pnpm build …"
  pnpm_run build || fail "pnpm build 构建失败（退出码 $?）"
fi
for out in lib/index.js lib/client.js lib/github-watch.js lib/feishu-watch.js; do
  [ -f "$out" ] || fail "构建产物缺失：$out"
done
node --check lib/index.js && node --check lib/client.js \
  && node --check lib/github-watch.js && node --check lib/feishu-watch.js \
  || fail "构建产物语法校验失败"
echo "✓ 构建完成：lib/index.js + lib/client.js + lib/github-watch.js + lib/feishu-watch.js"

# —— 测试：默认 vitest；FULL_TESTS=1 加跑类型检查；SKIP_TESTS=1 跳过 ——
if [ "${SKIP_TESTS:-}" = "1" ]; then
  echo "… SKIP_TESTS=1，跳过测试"
elif [ "${FULL_TESTS:-}" = "1" ]; then
  echo "→ 运行完整测试：pnpm typecheck + pnpm test …"
  pnpm_run typecheck || fail "类型检查失败（退出码 $?）"
  pnpm_run test || fail "完整测试失败（退出码 $?）"
  echo "✓ 完整测试通过（含类型检查）"
else
  echo "→ 运行插件测试：pnpm test …"
  pnpm_run test || fail "插件测试失败（退出码 $?）"
  echo "✓ 插件测试通过"
fi

# —— 版本号有自动 bump 时：测试已过，提交版本文件并回推发行分支，保持仓库与发行一致。
#    lib/ 在 .gitignore 中不入库、版本 bump 不涉 lockfile，故只提交 package.json ——
if [ -n "$bumpedFrom" ]; then
  if [ -z "${GIT_BRANCH:-}" ]; then
    echo "… 未注入 GIT_BRANCH：版本号已就地改为 $pkgVer 但未提交回推，请人工提交推送版本文件"
  else
    git add package.json || fail "版本 bump 暂存失败"
    git -c user.name="${BUMP_GIT_NAME:-superagent-release}" \
        -c user.email="${BUMP_GIT_EMAIL:-superagent-release@users.noreply.github.com}" \
        commit -q -m "发布 ${RELEASE_TAG}：版本号对齐发行 Tag（${bumpedFrom}→${pkgVer}，发行构建自动 bump）" || fail "版本 bump 提交失败"
    # 回推自动重试（GIT_PUSH_RETRIES，默认 3，递增退避）：一次性网络抖动不应杀死整个发行；
    # 远端地址含克隆凭据，失败输出先脱敏再回显；连接类失败与权限/分叉类失败分别给出对应诊断
    PUSH_RETRIES="${GIT_PUSH_RETRIES:-3}"
    case "$PUSH_RETRIES" in ''|*[!0-9]*) PUSH_RETRIES=3 ;; esac
    push_url=$(git remote get-url origin 2>/dev/null || echo "")
    push_mask(){ if [ -n "$push_url" ]; then sed -e "s#${push_url}#<repo>#g"; else cat; fi; }
    push_i=0
    while :; do
      push_i=$((push_i+1))
      push_out=$(git push origin "HEAD:${GIT_BRANCH}" 2>&1) && break
      printf '%s\n' "$push_out" | push_mask >&2
      if [ "$push_i" -ge "$PUSH_RETRIES" ]; then
        if printf '%s' "$push_out" | grep -Eq "Failed to connect|Couldn.t connect|Connection timed out|Connection refused|Operation timed out"; then
          fail "版本 bump 回推 origin/${GIT_BRANCH} 失败（已重试 $((push_i-1)) 次）：对端不可达/一次性网络抖动，与凭据无关：检查网络或经「附加环境变量」注入代理后重跑发行"
        fi
        fail "版本 bump 回推 origin/${GIT_BRANCH} 失败（克隆凭据无推送权限，或分支已有新提交）：人工执行 npm run bump -- $pkgVer 并推送后重跑发行"
      fi
      echo "… 回推失败（第 $push_i/$PUSH_RETRIES 次），等待 $((push_i*5))s 后重试" >&2
      sleep $((push_i*5))
    done
    echo "✓ 版本号 bump 已提交并回推 origin/${GIT_BRANCH}（${bumpedFrom}→${pkgVer}）"
  fi
fi

# —— 打包：pnpm pack 按 package.json files 收集发布文件，产出带版本号的安装包 ——
mkdir -p dist
echo "→ 打包发行安装包：pnpm pack …"
pnpm_run pack --pack-destination dist >/dev/null || fail "pnpm pack 打包失败（退出码 $?）"
pack="dist/dsh-superagent-${pkgVer}.tgz"
[ -f "$pack" ] || fail "pnpm pack 未产出 $pack"
tar -tzf "$pack" | grep -q 'package/lib/client.js'      || fail "安装包内容校验失败：缺少 lib/client.js"
tar -tzf "$pack" | grep -q 'package/lib/index.js'       || fail "安装包内容校验失败：缺少 lib/index.js"
# pnpm pack 只为 bin 入口保留执行语义，检查自更新实际下载的归档。
tar -tvf "$pack" package/scripts/gitcode-gh | awk '
  $NF == "package/scripts/gitcode-gh" && $1 ~ /^-..x/ { executable = 1 }
  END { exit !executable }
' || fail "安装包内容校验失败：scripts/gitcode-gh 缺失或不可执行"
echo "✓ 安装包就绪：$pack（$(du -h "$pack" | cut -f1)）"

echo "✓ 构建阶段全部完成${RELEASE_TAG:+：$RELEASE_TAG}（发行页「产物路径」配置 dist/*.tgz 即可随发行版上传）"
