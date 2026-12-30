#!/bin/bash
# ===========================================================================
# flclash 交叉编译脚本
# 将 mihomo 内核（Go）交叉编译为 HarmonyOS 可加载的动态库 libflclash.so
#
# 公开源码发行构建参数（源码与 Go module 与历史 1000009 预编译包不同，无法也不试图按字节复现历史二进制）：
#   GOOS=openharmony GOARCH=arm64 CGO_ENABLED=1
#   -buildmode=c-shared -tags "ohos with_gvisor"
#   启用默认编译优化与内联（不使用 -gcflags="all=-N -l"），通过 -trimpath -buildvcs=false
#   与 -ldflags "-s -w -X main.Version=..." 去除本机路径并裁剪符号体积。CGO 使用 OHOS NDK clang 与 sysroot。
#
# 前置条件：
#   1. DevEco Studio 自带的 OHOS NDK（含 sysroot 与 clang 工具链）
#      OHOS_NATIVE_HOME=/Applications/DevEco-Studio.app/Contents/sdk/default/openharmony/native
#   2. 项目锁定的鸿蒙 Go 移植版（go-ohos，当前仅支持 arm64）
#      GO_OHOS=/path/to/go-ohos/bin/go
#   4. Python 3（生成只用于 OHOS 构建的依赖 overlay，不修改 Go 模块缓存）
#   3. 内核源码 core/（执行 ./init_core.sh 初始化，版本见 kernel/upstream.sh）
#
# 用法：
#   ./build.sh                # 编译 arm64（默认，MatePad / 手机）
# ===========================================================================

set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
CORE_DIR="$SCRIPT_DIR/core"

# ---- 参数 -------
ARCH="${1:-arm64}"           # arm64（当前工具链唯一支持）
if [ "$ARCH" = "arm64" ]; then
  TARGET="aarch64"
  OUTDIR="arm64-v8a"
else
  TARGET="x86_64"
  OUTDIR="x86_64"
fi

# ---- 工具链路径（按需修改） ----
OHOS_NATIVE_HOME="${OHOS_NATIVE_HOME:-/Applications/DevEco-Studio.app/Contents/sdk/default/openharmony/native}"
GO_OHOS="${GO_OHOS:-go-ohos}"

TOOLCHAIN="$OHOS_NATIVE_HOME/llvm"
OUTPUT="$SCRIPT_DIR/../../libs/$OUTDIR/libflclash.so"
# shellcheck source=../../../kernel/upstream.sh
source "$SCRIPT_DIR/../../../kernel/upstream.sh"
# Use the exact stable tag in the embedded native version, not the dirty suffix
# from the intentionally applied local patches.
DEFAULT_CORE_VERSION="${MIHOMO_COMMIT:0:7}"
if [[ "$MIHOMO_BRANCH" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  DEFAULT_CORE_VERSION="$MIHOMO_BRANCH"
fi
CORE_VERSION="${CORE_VERSION:-$DEFAULT_CORE_VERSION}"

if [ ! -x "$GO_OHOS" ] && ! command -v "$GO_OHOS" >/dev/null 2>&1; then
  echo "错误：未找到 go-ohos。请设置 GO_OHOS=/path/to/go-ohos/bin/go" >&2
  exit 1
fi
if [ ! -x "$TOOLCHAIN/bin/clang" ]; then
  echo "错误：未找到 OHOS NDK clang：$TOOLCHAIN/bin/clang" >&2
  exit 1
fi
if [ "$ARCH" != "arm64" ]; then
  echo "错误：当前 项目锁定的鸿蒙 Go 移植版仅支持 arm64" >&2
  exit 1
fi
if [ ! -e "$CORE_DIR" ] && [ ! -L "$CORE_DIR" ]; then
  echo "错误：未找到内核源码 core/，请先运行 ./init_core.sh" >&2
  exit 1
fi

# Guard the upgrade boundary before any vendor/build work.
if [[ -e "$CORE_DIR/.git" ]]; then
  if [[ "$(git -C "$CORE_DIR" rev-parse HEAD 2>/dev/null || true)" != "$MIHOMO_COMMIT" ]]; then
    echo "错误：core 与 kernel/upstream.sh 的锁定提交不一致，请保留旧目录后重新初始化。" >&2
    exit 1
  fi
else
  # Official corresponding-source archives intentionally omit Git history.
  # Validate the exact exported patched tree against its release manifest.
  python3 "$SCRIPT_DIR/../../../kernel/source-snapshot.py" verify "$CORE_DIR" "$MIHOMO_COMMIT" "$SCRIPT_DIR/../../../kernel/source-snapshot.json"
fi
for patch_file in "$SCRIPT_DIR"/../../../kernel/patches/*.patch; do
  if ! git -C "$CORE_DIR" apply --reverse --check "$patch_file"; then
    echo "错误：core 缺少或修改了锁定补丁 $(basename "$patch_file")" >&2
    exit 1
  fi
done

# ---- 编译环境 ----
export CC="$TOOLCHAIN/bin/clang"
export CXX="$TOOLCHAIN/bin/clang++"
export CGO_AR="$TOOLCHAIN/bin/llvm-ar"
export GOOS="openharmony"
export GOARCH="$ARCH"
export GOARM64="${GOARM64:-v8.0}"
export CGO_ENABLED="1"
export CGO_CFLAGS="-Wno-error -ftls-model=global-dynamic --target=$TARGET-linux-ohos --sysroot=$OHOS_NATIVE_HOME/sysroot"
export CGO_LDFLAGS="--sysroot=$OHOS_NATIVE_HOME/sysroot --target=$TARGET-linux-ohos"

echo "==> 编译 libflclash.so ($ARCH)"
mkdir -p "$(dirname "$OUTPUT")"
cd "$SCRIPT_DIR"
# The platform supplies a documented VPN virtual-interface descriptor, not a
# socket to probe. Keep the adaptation scoped to this OHOS build and never
# change the module cache, external dependency lockfiles or system permissions.
OVERLAY_DIR="$(mktemp -d "${TMPDIR:-/tmp}/clashh-ohos-tun.XXXXXX")"
trap 'rm -rf -- "$OVERLAY_DIR"' EXIT
# Go 1.26 rejects overlay replacements under GOMODCACHE. Stage a private
# vendor tree from the locked module graph, leaving the checkout untouched.
export GOWORK=off GOTOOLCHAIN=local
if [[ "$("$GO_OHOS" env GOVERSION)" != go1.26.5 ]]; then
  echo "请使用 kernel/README.md 锁定的鸿蒙 Go 1.26.5 工具链" >&2
  exit 1
fi
"$GO_OHOS" mod vendor -o "$OVERLAY_DIR/vendor"
cp go.mod go.sum ./*.go "$OVERLAY_DIR/"
cp -R state tun tunprobe "$OVERLAY_DIR/"
cd "$OVERLAY_DIR"
META="$OVERLAY_DIR/vendor/github.com/metacubex"
mkdir "$OVERLAY_DIR/overlay"
python3 "$SCRIPT_DIR/prepare_ohos_tun_overlay.py" "$META/gvisor" "$META/sing-tun" "$OVERLAY_DIR/overlay" "$META/mihomo"

# 发行构建启用编译优化、内联与符号裁剪（-trimpath -s -w），避免 -gcflags="all=-N -l"
# 导致 gVisor/TLS/路由路径的额外堆分配、GC 压力与 100MB+ 产物膨胀。
"$GO_OHOS" build -trimpath -buildvcs=false -mod=vendor -overlay "$OVERLAY_DIR/overlay/overlay.json" -buildmode c-shared \
  -tags "ohos with_gvisor" \
  -ldflags "-s -w -X main.Version=$CORE_VERSION" \
  -o "$OUTPUT" .

echo "==> 完成: proxy_core/libs/$OUTDIR/libflclash.so"
