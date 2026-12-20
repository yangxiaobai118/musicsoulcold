#!/usr/bin/env bash
# Soulcold 原生 Linux 安装脚本（不用 Docker，直接跑在 systemd 下）。
#
# 用法（root）：
#   ./install-soulcold.sh /path/to/soulcold-1.0.1-linux-amd64.tar.gz \
#                         [/path/to/octo-yt-dlp-shim-2026.12.18.tar.gz]
# 不传第二个包时，脚本会尝试在第一个包旁边找 octo-yt-dlp-shim-*.tar.gz。
#
# 默认安装位置：
#   /opt/octo               主程序与静态资源（wwwroot/ Assets/ data/）
#   /opt/octo-yt-dlp-shim   yt-dlp shim（Python 源码、venv、bin/yt-dlp）
#   /etc/octo/octo.env      本机配置（Section__Key=value）
#   /var/lib/octo           settings.json 及状态
#   /srv/music              音乐目录（下载也落这里）
#
# 适用于 glibc ≥ 2.35 的系统：Debian 12、Ubuntu 22.04+、Fedora 36+。
# RHEL 9（glibc 2.34）不能跑原生二进制，请改用 Docker 或换发行版。

set -euo pipefail

if [ "$(id -u)" != "0" ]; then
  echo "请用 root 执行：sudo $0 ..." >&2
  exit 1
fi

main_tar="${1:-}"
shim_tar="${2:-}"

if [ -z "$main_tar" ] || [ ! -f "$main_tar" ]; then
  echo "用法：$0 <octo-<版本>-linux-amd64.tar.gz> [octo-yt-dlp-shim-<版本>.tar.gz]" >&2
  echo "未找到主程序包：${main_tar:-（未提供）}" >&2
  exit 1
fi
if [ -z "$shim_tar" ]; then
  shim_tar="$(ls -1 "$(dirname "$main_tar")"/octo-yt-dlp-shim-*.tar.gz 2>/dev/null | head -n 1 || true)"
fi
if [ -z "$shim_tar" ] || [ ! -f "$shim_tar" ]; then
  echo "找不到 yt-dlp shim 包，请把 octo-yt-dlp-shim-*.tar.gz 放到主程序包旁边，或作为第二个参数传入。" >&2
  exit 1
fi

# 有些机子没有 unzip；压缩包要求解压到 /tmp。
need_pkgs=(ca-certificates ffmpeg libchromaprint-tools python3-venv curl unzip)
echo ">>> 安装系统依赖：${need_pkgs[*]}"
if command -v apt-get >/dev/null 2>&1; then
  apt-get update
  apt-get install -y --no-install-recommends "${need_pkgs[@]}" fonts-dejavu-core fonts-noto-cjk fonts-symbola
elif command -v dnf >/dev/null 2>&1; then
  dnf install -y ca-certificates ffmpeg chromaprint-tools python3-venv curl unzip \
    dejavu-sans-fonts google-noto-sans-cjk-fonts google-noto-color-emoji-fonts
elif command -v yum >/dev/null 2>&1; then
  yum install -y ca-certificates ffmpeg chromaprint-tools python3-venv curl unzip
else
  echo "未能识别包管理器，请手动安装：ca-certificates、ffmpeg、fpcalc（libchromaprint-tools）、python3-venv、curl、unzip 与中文字体。" >&2
  exit 1
fi

echo ">>> 创建 octo 用户与目录"
if ! id -u octo >/dev/null 2>&1; then
  useradd --system --home-dir /var/lib/octo --shell /usr/sbin/nologin octo
fi
mkdir -p /srv/music /var/lib/octo /etc/octo /opt
chown octo:octo /srv/music /var/lib/octo

echo ">>> 解包主程序"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
tar -xzf "$main_tar" -C "$tmp"
main_dir="$(find "$tmp" -maxdepth 1 -mindepth 1 -type d | head -n 1)"
if [ -z "$main_dir" ] || [ ! -x "$main_dir/octo" ]; then
  echo "压缩包里没有找到 octo 可执行文件。" >&2
  exit 1
fi
if [ -d /opt/octo ]; then
  mv /opt/octo "/opt/octo.previous.$(date +%Y%m%d%H%M%S)"
  echo "已把旧的 /opt/octo 备份为 /opt/octo.previous.*"
fi
mv "$main_dir" /opt/octo
chmod -R a+rX /opt/octo

echo ">>> 解包 yt-dlp shim"
tar -xzf "$shim_tar" -C "$tmp"
shim_dir="$(find "$tmp" -maxdepth 1 -mindepth 1 -type d ! -path "$main_dir" | head -n 1)"
if [ -z "$shim_dir" ] || [ ! -f "$shim_dir/app.py" ]; then
  echo "压缩包里没有找到 shim 的 app.py。" >&2
  exit 1
fi
if [ -d /opt/octo-yt-dlp-shim ]; then
  mv /opt/octo-yt-dlp-shim "/opt/octo-yt-dlp-shim.previous.$(date +%Y%m%d%H%M%S)"
fi
mv "$shim_dir" /opt/octo-yt-dlp-shim

echo ">>> 准备 shim 的 Python 环境"
python3 -m venv /opt/octo-yt-dlp-shim/venv
/opt/octo-yt-dlp-shim/venv/bin/pip install --upgrade pip >/dev/null
/opt/octo-yt-dlp-shim/venv/bin/pip install -r /opt/octo-yt-dlp-shim/requirements.txt

mkdir -p /opt/octo-yt-dlp-shim/bin
echo ">>> 下载 yt-dlp 与 deno"
curl -fsSL -o /opt/octo-yt-dlp-shim/bin/yt-dlp https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp
chmod +x /opt/octo-yt-dlp-shim/bin/yt-dlp
chown -R octo:octo /opt/octo-yt-dlp-shim/bin

if [ "$(uname -m)" = "aarch64" ]; then
  deno_target="aarch64-unknown-linux-gnu"
elif [ "$(uname -m)" = "x86_64" ]; then
  deno_target="x86_64-unknown-linux-gnu"
else
  echo "不支持的 CPU 架构：$(uname -m)" >&2
  exit 1
fi
curl -fsSL -o /tmp/deno.zip "https://github.com/denoland/deno/releases/latest/download/deno-${deno_target}.zip"
unzip -o /tmp/deno.zip -d /usr/local/bin
chmod +x /usr/local/bin/deno
rm -f /tmp/deno.zip

echo ">>> 写入 /etc/octo/octo.env"
if [ ! -f /etc/octo/octo.env ]; then
  cat >/etc/octo/octo.env <<'EOF'
# Soulcold 本机配置（systemd 的 EnvironmentFile）。
# 写法与 docker-compose 传给容器的设置一致：Section__Key=value。
Server__Mode=Octo
# 不用 Soulseek 时，红心下载走 YouTube（需要 yt-dlp shim）。
Subsonic__DownloadSource=YouTube
Library__DownloadPath=/srv/music
YouTube__ShimUrl=http://127.0.0.1:8080
# 不用 slskd 时保持关闭，启动时就不去找它。
Soulseek__Enabled=false
# 原生安装没有 octo-sonic，关闭“相似推荐/过渡分析”。
RadioSources__SoundsAlike=false
# 不要向上游 Octo 的发布仓库检查更新，避免把 Soulcold 的改动覆盖掉。
Updates__Check=false
EOF
  chmod 640 /etc/octo/octo.env
fi

echo ">>> 安装 systemd 单元"
cp /opt/octo/octo.service /etc/systemd/system/octo.service
cp /opt/octo-yt-dlp-shim/octo-yt-dlp-shim.service /etc/systemd/system/octo-yt-dlp-shim.service
systemctl daemon-reload
systemctl enable --now octo-yt-dlp-shim.service
systemctl enable --now octo.service

echo
echo "完成。打开 http://<服务器地址>:5274/admin 创建管理员。"
echo "播放器：http://<服务器地址>:5274/player/"
echo "查看日志：journalctl -u octo -f"
echo "停止服务：systemctl stop octo octo-yt-dlp-shim"
