#!/usr/bin/env bash
# Soulcold 原生 Linux 一键安装脚本。
#
# 用法：
#   bash <(curl -Ls https://raw.githubusercontent.com/yangxiaobai118/musicsoulcold/main/install.sh)
#
# 脚本下载最新 Release 的 amd64/arm64 安装包，校验 SHA256，然后调用包内的
# install-soulcold.sh 安装到 /opt/octo、/etc/octo 和 /var/lib/octo。
# 需要 Linux、curl、tar、sha256sum；普通用户会自动调用 sudo。
set -euo pipefail

repo="yangxiaobai118/musicsoulcold"
api="https://api.github.com/repos/${repo}/releases/latest"
fallback_tag="v1.1.2"

case "$(uname -s)" in
  Linux) ;;
  *)
    echo "只支持 Linux 系统。" >&2
    exit 1
    ;;
esac

case "$(uname -m)" in
  x86_64|amd64) arch="amd64" ;;
  aarch64|arm64) arch="arm64" ;;
  *)
    echo "不支持的 CPU 架构：$(uname -m)（支持 x86_64/aarch64）" >&2
    exit 1
    ;;
esac

for cmd in curl tar sha256sum find; do
  command -v "$cmd" >/dev/null 2>&1 || {
    echo "缺少命令：${cmd}" >&2
    exit 1
  }
done

if [ "$(id -u)" -ne 0 ] && ! command -v sudo >/dev/null 2>&1; then
  echo "需要 root 权限，且系统没有 sudo；请用 root 运行。" >&2
  exit 1
fi

tag=""
if command -v sed >/dev/null 2>&1; then
  tag="$(curl -fsSL -H 'Accept: application/vnd.github+json' "$api" 2>/dev/null \
    | sed -n 's/^[[:space:]]*"tag_name":[[:space:]]*"\([^"]*\)".*/\1/p' \
    | head -n 1 || true)"
fi
if [ -z "$tag" ]; then
  tag="$fallback_tag"
  echo "无法查询最新 Release，改用 ${tag}。" >&2
fi

version="${tag#v}"
base="https://github.com/${repo}/releases/download/${tag}"
bundle="soulcold-${version}-linux-${arch}-install.tar.gz"
bundle_dir="soulcold-${version}-linux-${arch}-install"

tmp="$(mktemp -d)"
cleanup() { rm -rf "$tmp"; }
trap cleanup EXIT

echo "下载 Soulcold ${version}（${arch}）..."
curl -fL --retry 5 --retry-all-errors -o "${tmp}/${bundle}" "${base}/${bundle}"

if curl -fL --retry 5 --retry-all-errors -o "${tmp}/SHA256SUMS" "${base}/SHA256SUMS" 2>/dev/null; then
  ( cd "$tmp" && grep -F "$bundle" SHA256SUMS | sha256sum -c - )
fi

tar -xzf "${tmp}/${bundle}" -C "$tmp"
if [ ! -d "${tmp}/${bundle_dir}" ]; then
  echo "安装包结构不正确：找不到 ${bundle_dir}。" >&2
  exit 1
fi
( cd "${tmp}/${bundle_dir}" && sha256sum -c SHA256SUMS )

main="octo-${version}-linux-${arch}.tar.gz"
shim="$(find "${tmp}/${bundle_dir}" -maxdepth 1 -name 'octo-yt-dlp-shim-*.tar.gz' -print -quit)"
if [ -z "$shim" ] || [ ! -f "${tmp}/${bundle_dir}/${main}" ]; then
  echo "安装包里缺少主程序或 yt-dlp shim。" >&2
  exit 1
fi

installer="${tmp}/${bundle_dir}/install-soulcold.sh"
if [ ! -f "$installer" ]; then
  echo "安装包里缺少 install-soulcold.sh。" >&2
  exit 1
fi

echo "开始安装 Soulcold ${version}..."
install_env=()
for name in SLSKD_SOULSEEK_USERNAME SLSKD_SOULSEEK_PASSWORD SLSKD_SHARE_LIBRARY; do
  value="${!name:-}"
  if [ -n "$value" ]; then
    install_env+=("${name}=${value}")
  fi
done
if [ "${#install_env[@]}" -gt 0 ]; then
  if [ "$(id -u)" -eq 0 ]; then
    env "${install_env[@]}" bash "$installer" "${tmp}/${bundle_dir}/${main}" "$shim"
  else
    sudo env "${install_env[@]}" bash "$installer" "${tmp}/${bundle_dir}/${main}" "$shim"
  fi
else
  if [ "$(id -u)" -eq 0 ]; then
    bash "$installer" "${tmp}/${bundle_dir}/${main}" "$shim"
  else
    sudo bash "$installer" "${tmp}/${bundle_dir}/${main}" "$shim"
  fi
fi

echo "Soulcold ${version} 安装完成。"
