#!/usr/bin/env bash
# 在 Linux 构建机上编译 Soulcold，并打成 install-soulcold.sh 可直接安装的原生包。
# 全程不使用 Docker。
#
# 用法：
#   ./deploy/native/build-soulcold.sh <上游原生包.tar.gz>
#
# 参数是上游 Octo 发布页里的原生包，例如：
#   octo-2026.11.15-linux-amd64.tar.gz
# 只用它里面的 data/（地名数据与 Octo Music Graph）和 native-install.txt；主程序会换成
# 当前源码编译出来的 Soulcold 二进制。
#
# 需要：Rust 1.99（rust-toolchain.toml 会自动选择）、gcc/cc、Linux 环境。
# 如果内存紧张，可以这样跑：
#   CARGO_BUILD_JOBS=2 CARGO_PROFILE_RELEASE_LTO=off ./deploy/native/build-soulcold.sh ...
set -euo pipefail

repo="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$repo"

if [ "$#" -lt 1 ]; then
  echo "用法：$0 <上游原生包.tar.gz>" >&2
  echo "例如：$0 ~/Downloads/octo-2026.11.15-linux-amd64.tar.gz" >&2
  exit 1
fi

base_tar="$1"
if [ ! -f "$base_tar" ]; then
  echo "找不到上游原生包：$base_tar" >&2
  exit 1
fi
if ! command -v cargo >/dev/null 2>&1; then
  echo "找不到 cargo。请先安装 Rust 1.99：https://rustup.rs" >&2
  exit 1
fi
if [ "$(uname -s)" != "Linux" ]; then
  echo "这个脚本只能在 Linux 上运行。" >&2
  exit 1
fi

case "$(uname -m)" in
  x86_64) arch=amd64 ;;
  aarch64) arch=arm64 ;;
  *)
    echo "不支持的 CPU 架构：$(uname -m)（只支持 x86_64 / aarch64）" >&2
    exit 1
    ;;
esac

version="$(tr -d ' \r\n' < VERSION)"
if [ -z "$version" ]; then
  echo "VERSION 文件是空的。" >&2
  exit 1
fi

work="$(mktemp -d)"
trap 'rm -rf -- "$work"' EXIT
pkg_name="octo-$version-linux-$arch"
pkg="$work/$pkg_name"
base_dir="$work/base"
mkdir -p "$pkg" "$base_dir" dist

echo ">>> 编译 Soulcold $version（$arch）"
# 关掉 LTO 可以显著降低链接内存；功能不变。
export CARGO_PROFILE_RELEASE_LTO="${CARGO_PROFILE_RELEASE_LTO:-off}"
export CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-2}"
cargo build --release --locked --package octo --bin octo

echo ">>> 组装原生发布目录"
cp target/release/octo "$pkg/octo"
cp -a wwwroot Assets "$pkg/"
cp LICENSE "$pkg/"
cp deploy/native/octo.service "$pkg/octo.service"
cp deploy/native/slskd.service "$pkg/slskd.service"

echo ">>> 从上游包里取 data/ 和 native-install.txt"
tar -xzf "$base_tar" -C "$base_dir"
base_root="$(find "$base_dir" -maxdepth 1 -mindepth 1 -type d | head -n 1 || true)"
for need in data native-install.txt; do
  if [ -z "$base_root" ] || [ ! -e "$base_root/$need" ]; then
    echo "上游包里没有 $need，无法生成完整的原生安装包。" >&2
    exit 1
  fi
done
cp -a "$base_root/data" "$pkg/"
cp "$base_root/native-install.txt" "$pkg/"
if [ -d "$base_root/licenses" ]; then
  cp -a "$base_root/licenses" "$pkg/"
fi

echo ">>> 打包"
out="dist/$pkg_name.tar.gz"
tar -C "$work" --sort=name --owner=0 --group=0 --numeric-owner \
  -czf "$out" "$pkg_name"
( cd dist && sha256sum "$pkg_name.tar.gz" > SHA256SUMS )

echo
echo "完成："
echo "  $repo/$out"
echo
echo "把下面两个文件拷到目标 Linux 服务器，然后执行 install-soulcold.sh："
echo "  $out"
echo "  octo-yt-dlp-shim-<版本>.tar.gz（上游发布页下载）"
echo
echo "安装："
echo "  sudo ./deploy/native/install-soulcold.sh $out octo-yt-dlp-shim-<版本>.tar.gz"
