#!/usr/bin/env bash
# Soulcold 原生 Linux 安装脚本（不用 Docker，直接跑在 systemd 下）。
#
# 用法（root）：
#   ./install-soulcold.sh /path/to/soulcold-1.1.2-linux-amd64.tar.gz \
#                         [/path/to/octo-yt-dlp-shim-2026.12.18.tar.gz]
# 不传第二个包时，脚本会尝试在第一个包旁边找 octo-yt-dlp-shim-*.tar.gz。
#
# 默认安装位置：
#   /opt/octo               主程序与静态资源（wwwroot/ Assets/ data/）
#   /opt/octo-yt-dlp-shim   yt-dlp shim（Python 源码、venv、bin/yt-dlp）
#   /opt/slskd              slskd（Soulseek 客户端）
#   /etc/octo/octo.env      本机配置（Section__Key=value）
#   /var/lib/octo           settings.json 及状态
#   /var/lib/slskd          slskd 账本、日志和配置（slskd.yml）
#   /srv/music              音乐目录（下载也落这里）
#
# 适用于 glibc ≥ 2.35 的系统：Debian 12、Ubuntu 22.04+、Fedora 36+。
# RHEL 9（glibc 2.34）不能跑原生二进制，请改用 Docker 或换发行版。

set -euo pipefail

if [ "$(id -u)" != "0" ]; then
  echo "请用 root 执行：sudo $0 ..." >&2
  exit 1
fi

env_file=/etc/octo/octo.env
settings_file=/var/lib/octo/settings.json
slskd_version=0.26.2
slskd_dir=/opt/slskd
slskd_app_dir=/var/lib/slskd
slskd_config="${slskd_app_dir}/slskd.yml"
update_repo=yangxiaobai118/musicsoulcold
# AcoustID 应用程序密钥：“下载校验”页的“连接 AcoustID”按钮需要它。安装包已内置同一把；
# 想换成自己的 AcoustID 应用时，安装前设置 ACOUSTID_API_KEY 覆盖。
acoustid_api_key="${ACOUSTID_API_KEY:-cf2Bda1IqL}"

get_env() {
  local key="$1"
  [ -f "$env_file" ] || return 0
  sed -n "s/^${key}=//p" "$env_file" | tail -n 1
}

set_env() {
  local key="$1" value="$2"
  python3 - "$env_file" "$key" "$value" <<'PY'
import sys

path, key, value = sys.argv[1:4]
try:
    with open(path, encoding="utf-8") as handle:
        lines = handle.readlines()
except FileNotFoundError:
    lines = []
out = []
replaced = False
for line in lines:
    if line.startswith(key + "="):
        if not replaced:
            out.append(f"{key}={value}\n")
            replaced = True
        continue
    out.append(line)
if not replaced:
    if out and not out[-1].endswith("\n"):
        out[-1] += "\n"
    out.append(f"{key}={value}\n")
with open(path, "w", encoding="utf-8") as handle:
    handle.writelines(out)
PY
}

is_true() {
  case "${1:-}" in
    1|[Tt][Rr][Uu][Ee]|[Yy][Ee][Ss]|[Yy]|[Oo][Nn]) return 0 ;;
    *) return 1 ;;
  esac
}

detect_server_ip() {
  local address=""
  if command -v ip >/dev/null 2>&1; then
    address="$(ip -4 route get 1.1.1.1 2>/dev/null | awk '{for (i = 1; i <= NF; i++) if ($i == "src") { print $(i + 1); exit }}')"
  fi
  if [ -z "$address" ] && command -v hostname >/dev/null 2>&1; then
    address="$(hostname -I 2>/dev/null | tr ' ' '\n' | awk '/^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$/ && $0 !~ /^127\./ { print; exit }')"
  fi
  if [ -z "$address" ] && command -v ip >/dev/null 2>&1; then
    address="$(ip -4 -o addr show scope global 2>/dev/null | awk '{ sub(/\/.*/, "", $4); print $4; exit }')"
  fi
  if [ -z "$address" ]; then
    address="<服务器地址>"
  fi
  printf '%s' "$address"
}

cleanup_install() {
  local status=$?
  if [ -n "${tmp:-}" ]; then
    rm -rf "$tmp" 2>/dev/null || true
  fi
  if [ "$status" -ne 0 ]; then
    echo "安装失败；尝试重新启动已有服务..." >&2
    if command -v systemctl >/dev/null 2>&1; then
      systemctl start octo-yt-dlp-shim.service 2>/dev/null || true
      systemctl start slskd.service 2>/dev/null || true
      systemctl start octo.service 2>/dev/null || true
    fi
  fi
  exit "$status"
}

# Read a scalar from the simple YAML slskd writes. List items are ignored; the settings this
# installer reads are single values at paths such as web.authentication.password.
yaml_scalar() {
  [ -f "$slskd_config" ] || return 0
  python3 - "$slskd_config" "$1" <<'PY'
import json
import sys

path, wanted = sys.argv[1], tuple(sys.argv[2].split("."))
try:
    with open(path, encoding="utf-8") as handle:
        lines = handle.readlines()
except OSError:
    raise SystemExit()
stack = []
for raw in lines:
    line = raw.rstrip("\n")
    stripped = line.strip()
    if not stripped or stripped.startswith("#"):
        continue
    indent = len(line) - len(line.lstrip(" "))
    if stripped.startswith("- "):
        continue
    if ":" not in stripped:
        continue
    key, value = stripped.split(":", 1)
    key = key.strip().strip("'\"")
    while stack and stack[-1][0] >= indent:
        stack.pop()
    if value.strip():
        if tuple([item[1] for item in stack] + [key]) == wanted:
            value = value.strip()
            if value in ("null", "~"):
                raise SystemExit()
            if value.startswith('"') and value.endswith('"'):
                try:
                    value = json.loads(value)
                except json.JSONDecodeError:
                    value = value[1:-1]
            elif value.startswith("'") and value.endswith("'"):
                value = value[1:-1].replace("''", "'")
            print(value)
            raise SystemExit()
    else:
        stack.append((indent, key))
PY
}

write_slskd_config() {
  local api_pass="$1" soulseek_user="$2" soulseek_pass="$3"
  python3 - "$slskd_config" "$api_pass" "$soulseek_user" "$soulseek_pass" <<'PY'
import json
import os
import sys

path, api_pass, soulseek_user, soulseek_pass = sys.argv[1:5]

def quote(value):
    return json.dumps(value, ensure_ascii=False)

lines = [
    "# 由 Soulcold 安装器生成。可以继续修改，修改后重启 slskd。",
    "remote_configuration: true",
    "directories:",
    "  incomplete: " + quote("/var/lib/slskd/incomplete"),
    "  downloads: " + quote("/srv/music"),
    "web:",
    "  authentication:",
    "    username: " + quote("slskd"),
    "    password: " + quote(api_pass),
]
if soulseek_user and soulseek_pass:
    lines += [
        "soulseek:",
        "  username: " + quote(soulseek_user),
        "  password: " + quote(soulseek_pass),
    ]
else:
    lines += ["soulseek:", "  username: null", "  password: null"]
# 巨型帧（MTU 9000）的主机登录后收不到服务器应答；这里固定向服务器通告 1500。
lines += ["  connection:", "    mtu: 1500"]
with open(path, "w", encoding="utf-8") as handle:
    handle.write("\n".join(lines) + "\n")
os.chmod(path, 0o600)
PY
}

# Update the Soulseek network account in a slskd.yml this installer wrote. Other YAML is left
# alone; a file someone else wrote is never rewritten here.
set_slskd_soulseek_credentials() {
  local soulseek_user="$1" soulseek_pass="$2"
  [ -f "$slskd_config" ] || return 0
  if ! head -n 1 "$slskd_config" | grep -q '由 Soulcold 安装器生成'; then
    echo "警告：${slskd_config} 不是 Soulcold 安装器生成的，未改写其中的 Soulseek 账号。" >&2
    return 1
  fi
  python3 - "$slskd_config" "$soulseek_user" "$soulseek_pass" <<'PY'
import json
import sys

path, soulseek_user, soulseek_pass = sys.argv[1:4]
with open(path, encoding="utf-8") as handle:
    lines = handle.readlines()
start = next((i for i, line in enumerate(lines) if line.rstrip() == "soulseek:"), None)
if start is None:
    lines += ["soulseek:", f"  username: {json.dumps(soulseek_user)}", f"  password: {json.dumps(soulseek_pass)}"]
else:
    end = len(lines)
    for i in range(start + 1, len(lines)):
        line = lines[i]
        if line.strip() and not line.startswith(" "):
            end = i
            break
    seen_user = False
    seen_pass = False
    for i in range(start + 1, end):
        stripped = lines[i].lstrip(" ")
        if stripped.startswith("username:"):
            lines[i] = f"  username: {json.dumps(soulseek_user)}\n"
            seen_user = True
        elif stripped.startswith("password:"):
            lines[i] = f"  password: {json.dumps(soulseek_pass)}\n"
            seen_pass = True
    if not seen_user:
        lines.insert(end, f"  username: {json.dumps(soulseek_user)}\n")
        end += 1
    if not seen_pass:
        lines.insert(end, f"  password: {json.dumps(soulseek_pass)}\n")
with open(path, "w", encoding="utf-8") as handle:
    handle.writelines(lines)
PY
}

# 巨型帧（MTU 9000）主机上 slskd 登录后收不到服务器应答，会反复掉线；
# 给安装器自己写出的 slskd.yml 补上 soulseek.connection.mtu: 1500。
ensure_slskd_mtu() {
  [ -f "$slskd_config" ] || return 0
  head -n 1 "$slskd_config" | grep -q "由 Soulcold 安装器生成" || return 0
  python3 - "$slskd_config" <<'PY'
import sys

path = sys.argv[1]
with open(path, encoding="utf-8") as handle:
    lines = handle.readlines()
start = next((i for i, line in enumerate(lines) if line.rstrip() == "soulseek:"), None)
if start is None:
    raise SystemExit()
end = len(lines)
for i in range(start + 1, len(lines)):
    line = lines[i]
    if line.strip() and not line.startswith(" "):
        end = i
        break
if any(lines[i].strip() == "connection:" for i in range(start + 1, end)):
    raise SystemExit()
lines[end:end] = ["  connection:" + chr(10), "    mtu: 1500" + chr(10)]
with open(path, "w", encoding="utf-8") as handle:
    handle.writelines(lines)
PY
}

# 旧安装可能把上游仓库保存成了 Updates.Repo。只把这个旧值（或空值）迁移到 Soulcold 的仓库，
# 用户自己选择的仓库保持不动。
migrate_update_repo_settings() {
  [ -f "$settings_file" ] || return 0
  python3 - "$settings_file" <<'PY'
import json
import os
import shutil
import sys
import time

path = sys.argv[1]
try:
    with open(path, encoding="utf-8") as handle:
        data = json.load(handle)
except Exception as error:
    print(f"警告：无法读取 {path}，保留原样：{error}", file=sys.stderr)
    raise SystemExit()
if not isinstance(data, dict):
    raise SystemExit()
updates = data.get("Updates")
if not isinstance(updates, dict):
    raise SystemExit()
current = str(updates.get("Repo") or "").strip().rstrip("/")
if current not in ("", "winters27/octo"):
    raise SystemExit()
updates["Repo"] = "yangxiaobai118/musicsoulcold"
backup = path + ".pre-soulcold-update." + time.strftime("%Y%m%d%H%M%S")
shutil.copy2(path, backup)
os.chmod(backup, 0o600)
temporary = path + ".soulcold-update.tmp"
with open(temporary, "w", encoding="utf-8") as handle:
    json.dump(data, handle, ensure_ascii=False, indent=2)
    handle.write("\n")
st = os.stat(path)
os.chown(temporary, st.st_uid, st.st_gid)
os.chmod(temporary, 0o600)
os.replace(temporary, path)
PY
}

# Apply what the installer knows to settings.json when it already exists. The settings file is
# above .env: a value saved by the dashboard hides the environment. Only known fields are
# changed; unknown ones and a person's own ordering of other sources are kept.
patch_octo_settings() {
  local enabled="$1" base_url="$2" api_user="$3" api_pass="$4" share="$5" prefer_soulseek="$6"
  [ -f "$settings_file" ] || return 0
  python3 - "$settings_file" "$enabled" "$base_url" "$api_user" "$api_pass" "$share" "$prefer_soulseek" <<'PY'
import json
import os
import shutil
import sys
import time

path, enabled, base_url, api_user, api_pass, share, prefer_soulseek = sys.argv[1:8]
try:
    with open(path, encoding="utf-8") as handle:
        data = json.load(handle)
except Exception as error:
    print(f"警告：无法读取 {path}，保留原样：{error}", file=sys.stderr)
    raise SystemExit()
if not isinstance(data, dict):
    print(f"警告：{path} 不是 JSON 对象，保留原样。", file=sys.stderr)
    raise SystemExit()

backup = path + ".pre-slskd." + time.strftime("%Y%m%d%H%M%S")
shutil.copy2(path, backup)
os.chmod(backup, 0o600)

soulseek = data.get("Soulseek")
if not isinstance(soulseek, dict):
    soulseek = {}
    data["Soulseek"] = soulseek
soulseek["Enabled"] = enabled == "true"
soulseek["OutageHoldHours"] = 0
if base_url:
    soulseek["BaseUrl"] = base_url
if api_user:
    soulseek["Username"] = api_user
if api_pass:
    soulseek["Password"] = api_pass
if share in ("true", "false"):
    soulseek["ShareLibrary"] = share == "true"
soulseek["SharedFolders"] = "[Music]/srv/music"

subsonic = data.get("Subsonic")
if not isinstance(subsonic, dict):
    subsonic = {}
    data["Subsonic"] = subsonic
if prefer_soulseek == "true":
    sources = subsonic.get("HeartDownloadSources")
    if isinstance(sources, list):
        soulseek_row = None
        youtube_row = None
        others = []
        for row in sources:
            if isinstance(row, dict) and str(row.get("Source", "")).lower() == "soulseek":
                soulseek_row = row
            elif isinstance(row, dict) and str(row.get("Source", "")).lower() == "youtube":
                youtube_row = row
            else:
                others.append(row)
        if soulseek_row is None:
            soulseek_row = {"Source": "Soulseek"}
        if youtube_row is None:
            youtube_row = {"Source": "YouTube"}
        soulseek_row["SongEnabled"] = True
        soulseek_row["AlbumEnabled"] = True
        youtube_row["SongEnabled"] = True
        youtube_row["AlbumEnabled"] = True
        subsonic["HeartDownloadSources"] = [soulseek_row, youtube_row, *others]
    subsonic["DownloadSource"] = "SoulseekThenYouTube"

temporary = path + ".slskd.tmp"
with open(temporary, "w", encoding="utf-8") as handle:
    json.dump(data, handle, ensure_ascii=False, indent=2)
    handle.write("\n")
st = os.stat(path)
os.chown(temporary, st.st_uid, st.st_gid)
os.chmod(temporary, 0o600)
os.replace(temporary, path)
PY
}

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
need_pkgs=(ca-certificates ffmpeg libchromaprint-tools libicu-dev python3-venv curl unzip)
echo ">>> 安装系统依赖：${need_pkgs[*]}"
if command -v apt-get >/dev/null 2>&1; then
  apt-get update
  apt-get install -y --no-install-recommends "${need_pkgs[@]}" fonts-dejavu-core fonts-noto-cjk fonts-symbola
elif command -v dnf >/dev/null 2>&1; then
  dnf install -y ca-certificates ffmpeg chromaprint-tools libicu python3-venv curl unzip \
    dejavu-sans-fonts google-noto-sans-cjk-fonts google-noto-color-emoji-fonts
elif command -v yum >/dev/null 2>&1; then
  yum install -y ca-certificates ffmpeg chromaprint-tools libicu python3-venv curl unzip
else
  echo "未能识别包管理器，请手动安装：ca-certificates、ffmpeg、fpcalc（libchromaprint-tools）、libicu、python3-venv、curl、unzip 与中文字体。" >&2
  exit 1
fi

echo ">>> 创建 octo 用户与目录"
if ! id -u octo >/dev/null 2>&1; then
  useradd --system --home-dir /var/lib/octo --shell /usr/sbin/nologin octo
fi
mkdir -p /srv/music /var/lib/octo /etc/octo /opt
chown octo:octo /srv/music /var/lib/octo
chmod u+rwx /srv/music /var/lib/octo

echo ">>> 解包主程序"
# 升级时先停掉旧进程；下面的 restart 会重新拉起新版本。
systemctl stop octo.service 2>/dev/null || true
tmp="$(mktemp -d)"
trap cleanup_install EXIT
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
systemctl stop octo-yt-dlp-shim.service 2>/dev/null || true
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

echo ">>> 准备 slskd（Soulseek）"
install_local_slskd=true
existing_base_url="$(get_env Soulseek__BaseUrl)"
case "$existing_base_url" in
  ""|"http://127.0.0.1:5030"|"http://localhost:5030") ;;
  *)
    install_local_slskd=false
    echo "检测到已有 Soulseek 地址 ${existing_base_url}，保留现有 slskd，不安装本机 slskd。"
    ;;
esac
if [ "$install_local_slskd" = true ] && [ -f /etc/systemd/system/slskd.service ] && [ ! -f "$slskd_config" ]; then
  install_local_slskd=false
  echo "检测到已有的 slskd.service，保留它，不替换为本机安装版。"
fi

soulseek_user="${SLSKD_SOULSEEK_USERNAME:-}"
soulseek_pass="${SLSKD_SOULSEEK_PASSWORD:-}"
existing_soulseek_user="$(yaml_scalar soulseek.username)"
# 没通过环境变量给账号、已有 slskd 配置里也还没有账号时，在终端里问一次（回车默认 N 跳过）。
if [ -z "$soulseek_user" ] && [ -z "$soulseek_pass" ] && [ -z "$existing_soulseek_user" ] && [ "$install_local_slskd" = true ] && [ -t 0 ]; then
  echo
  echo ">>> Soulseek 账号"
  echo "Soulseek 账号用来登录 Soulseek 网络，不是 slskd 网页/API 的登录。"
  echo "现在填写，安装完成后就能用 Soulseek 下载；跳过则之后可在 slskd 页面填写。"
  printf "是否现在填写 Soulseek 账号和密码？[y/N] "
  soulseek_answer=""
  read -r soulseek_answer || true
  case "$soulseek_answer" in
    [yY]|[yY][eE][sS])
      printf "Soulseek 用户名："
      read -r soulseek_user || soulseek_user=""
      printf "Soulseek 密码（输入不显示）："
      read -rs soulseek_pass || soulseek_pass=""
      echo
      if [ -z "$soulseek_user" ] || [ -z "$soulseek_pass" ]; then
        echo "用户名或密码为空，跳过 Soulseek 账号。"
        soulseek_user=""
        soulseek_pass=""
      fi
      ;;
    *)
      echo "跳过 Soulseek 账号；之后可在 slskd 页面（端口 5030）填写。"
      ;;
  esac
fi
slskd_api_user="slskd"
slskd_api_pass=""
soulseek_configured=false
slskd_integrated=false

if [ "$install_local_slskd" = true ]; then
  slskd_integrated=true
  case "$(uname -m)" in
    x86_64|amd64)
      slskd_arch=x64
      slskd_sha=53102e91e0123f62d17627d5e02a24d9dcd08a165e75182c0f1d76d087510f37
      ;;
    aarch64|arm64)
      slskd_arch=arm64
      slskd_sha=b8acb302df08f7751f2068c779380dec136882adb5af82a081cd0ead8f028a51
      ;;
    *)
      echo "不支持的 CPU 架构：$(uname -m)" >&2
      exit 1
      ;;
  esac
  echo ">>> 下载 slskd ${slskd_version}（${slskd_arch}）"
  slskd_zip="${tmp}/slskd-${slskd_version}.zip"
  curl -fsSL --retry 5 --retry-all-errors -o "$slskd_zip" \
    "https://github.com/slskd/slskd/releases/download/${slskd_version}/slskd-${slskd_version}-linux-${slskd_arch}.zip"
  echo "${slskd_sha}  ${slskd_zip}" | sha256sum -c -
  mkdir -p "${tmp}/slskd-unpack"
  unzip -q "$slskd_zip" -d "${tmp}/slskd-unpack"
  if [ ! -f "${tmp}/slskd-unpack/slskd" ]; then
    echo "slskd 压缩包里没有可执行文件。" >&2
    exit 1
  fi
  chmod +x "${tmp}/slskd-unpack/slskd"

  systemctl stop slskd.service 2>/dev/null || true
  if [ -d "$slskd_dir" ]; then
    mv "$slskd_dir" "${slskd_dir}.previous.$(date +%Y%m%d%H%M%S)"
    echo "已把旧的 /opt/slskd 备份为 /opt/slskd.previous.*"
  fi
  mv "${tmp}/slskd-unpack" "$slskd_dir"
  chmod -R a+rX "$slskd_dir"
  mkdir -p "${slskd_app_dir}/incomplete"
  chown -R octo:octo "$slskd_app_dir"

  if [ -f "$slskd_config" ]; then
    echo ">>> 保留已有的 ${slskd_config}"
    parsed_api_user="$(yaml_scalar web.authentication.username)"
    parsed_api_pass="$(yaml_scalar web.authentication.password)"
    if [ -n "$parsed_api_user" ] && [ -n "$parsed_api_pass" ]; then
      slskd_api_user="$parsed_api_user"
      slskd_api_pass="$parsed_api_pass"
    else
      resolved_api_user="$(get_env Soulseek__Username)"
      resolved_api_pass="$(get_env Soulseek__Password)"
      if [ -n "$resolved_api_user" ] && [ -n "$resolved_api_pass" ]; then
        slskd_api_user="$resolved_api_user"
        slskd_api_pass="$resolved_api_pass"
      else
        echo "警告：无法从 slskd 配置中读出网页登录，也没有现成的 Octo 登录；请在管理台填写 slskd 登录。" >&2
      fi
    fi
    if [ -n "$soulseek_user" ] && [ -n "$soulseek_pass" ]; then
      set_slskd_soulseek_credentials "$soulseek_user" "$soulseek_pass" || true
    fi
    parsed_soulseek_user="$(yaml_scalar soulseek.username)"
    parsed_soulseek_pass="$(yaml_scalar soulseek.password)"
    if [ -n "$parsed_soulseek_user" ] && [ -n "$parsed_soulseek_pass" ]; then
      soulseek_configured=true
    fi
    parsed_remote_config="$(yaml_scalar remote_configuration)"
    if [ "$parsed_remote_config" != "true" ]; then
      echo "警告：${slskd_config} 没有开启 remote_configuration，管理台的“分享我的曲库”开关会不可用。" >&2
    fi
    parsed_downloads="$(yaml_scalar directories.downloads)"
    if [ -n "$parsed_downloads" ] && [ "$parsed_downloads" != "/srv/music" ]; then
      echo "警告：slskd 下载目录是 ${parsed_downloads}，不是 Octo 的 /srv/music；请在 slskd 配置中改好后重启。" >&2
    fi
  else
    if [ -n "$soulseek_user" ] && [ -z "$soulseek_pass" ]; then
      echo "环境变量只提供了 Soulseek 用户名，没有密码；本次不写入 Soulseek 登录。"
      soulseek_user=""
    fi
    if [ -z "$soulseek_user" ]; then
      soulseek_pass=""
    fi
    slskd_api_pass="$(python3 -c 'import secrets; print(secrets.token_hex(16))')"
    write_slskd_config "$slskd_api_pass" "$soulseek_user" "$soulseek_pass"
    chown octo:octo "$slskd_config"
    chmod 600 "$slskd_config"
    if [ -n "$soulseek_user" ] && [ -n "$soulseek_pass" ]; then
      soulseek_configured=true
    fi
    echo ">>> 已生成 slskd 配置 ${slskd_config}"
  fi
  ensure_slskd_mtu
  chown octo:octo "$slskd_config"
  chmod 600 "$slskd_config"

  if [ ! -f /opt/octo/slskd.service ]; then
    echo "主程序包里缺少 slskd.service，无法安装 slskd 服务。" >&2
    exit 1
  fi
  cp /opt/octo/slskd.service /etc/systemd/system/slskd.service
fi

echo ">>> 写入 /etc/octo/octo.env"
if [ ! -f /etc/octo/octo.env ]; then
  cat >/etc/octo/octo.env <<'EOF'
# Soulcold 本机配置（systemd 的 EnvironmentFile）。
# 写法与 docker-compose 传给容器的设置一致：Section__Key=value。
Server__Mode=Octo
# Soulseek 先试，失败或没有副本时回退 YouTube。
Subsonic__DownloadSource=SoulseekThenYouTube
Library__DownloadPath=/srv/music
YouTube__ShimUrl=http://127.0.0.1:8080
# slskd（Soulseek）始终作为附加下载源。Soulseek__Password 是安装器生成的 slskd 网页/API 密码。
Soulseek__Enabled=true
Soulseek__BaseUrl=http://127.0.0.1:5030
Soulseek__Username=slskd
# 不等待 Soulseek 维护窗口，失败立刻回退 YouTube。
Soulseek__OutageHoldHours=0
# 管理台“分享我的曲库”开关使用这个目录；On 后 slskd 会以此名称共享 /srv/music。
Soulseek__SharedFolders=[Music]/srv/music
Soulseek__ShareLibrary=false
# 原生安装没有 octo-sonic，关闭“相似推荐/过渡分析”。
RadioSources__SoundsAlike=false
# 更新检查使用 Soulcold 自己的 Release；自动检查默认关闭，可在管理台手动检查。
Updates__Repo=yangxiaobai118/musicsoulcold
Updates__Check=false
EOF
  chmod 640 /etc/octo/octo.env
fi

# “连接 AcoustID”按钮需要应用程序密钥：没有设置时写入内置的那把。
if [ -z "$(get_env Soulseek__AcoustIdApiKey)" ]; then
  set_env Soulseek__AcoustIdApiKey "$acoustid_api_key"
fi

# 旧安装器可能没写更新仓库，或写成了上游仓库。只迁移这些旧值，用户主动选择的其他仓库保持不动。
if grep -Eq '^Updates__Repo=(winters27/octo/?)?[[:space:]]*$' "$env_file" 2>/dev/null; then
  set_env Updates__Repo "$update_repo"
fi
migrate_update_repo_settings

share_choice="${SLSKD_SHARE_LIBRARY:-}"
if [ -n "$share_choice" ]; then
  if is_true "$share_choice"; then
    share_choice=true
  else
    case "${share_choice,,}" in
      false|0|no|n|off) share_choice=false ;;
      *)
        echo "忽略无法识别的 SLSKD_SHARE_LIBRARY=${share_choice}；请使用 true 或 false。"
        share_choice=""
        ;;
    esac
  fi
fi
if [ "$slskd_integrated" = true ]; then
  set_env Soulseek__BaseUrl http://127.0.0.1:5030
  if [ -n "$slskd_api_user" ] && [ -n "$slskd_api_pass" ]; then
    set_env Soulseek__Username "$slskd_api_user"
    set_env Soulseek__Password "$slskd_api_pass"
  fi
  set_env Soulseek__SharedFolders '[Music]/srv/music'
  # slskd is always an additional source: Soulseek first, YouTube when it fails or has no copy.
  set_env Soulseek__Enabled true
  set_env Subsonic__DownloadSource SoulseekThenYouTube
  # Never wait hours for a Soulseek outage before the YouTube fallback.
  set_env Soulseek__OutageHoldHours 0
  if [ -n "$share_choice" ]; then
    set_env Soulseek__ShareLibrary "$share_choice"
    if [ "$share_choice" = true ]; then
      echo "Soulseek 分享已打开；如需外网访问，请在路由器转发 TCP 50300（不要转发 5030）。"
    fi
  fi
  if [ -f "$settings_file" ] && grep -q '"HeartDownloadSources"' "$settings_file"; then
    echo "管理台已保存自定义喜欢来源；安装器会把 Soulseek 放第一位、YouTube 放第二位作为回退。"
  fi
  if [ -n "$slskd_api_pass" ]; then
    settings_api_user="$slskd_api_user"
  else
    settings_api_user=""
  fi
  patch_octo_settings \
    "true" \
    "http://127.0.0.1:5030" \
    "$settings_api_user" \
    "$slskd_api_pass" \
    "$share_choice" \
    "true"
fi

echo ">>> 安装 systemd 单元"
cp /opt/octo/octo.service /etc/systemd/system/octo.service
cp /opt/octo-yt-dlp-shim/octo-yt-dlp-shim.service /etc/systemd/system/octo-yt-dlp-shim.service
services=(octo-yt-dlp-shim.service octo.service)
if [ "$slskd_integrated" = true ]; then
  services=(slskd.service "${services[@]}")
fi
systemctl daemon-reload
systemctl enable "${services[@]}"
systemctl restart octo-yt-dlp-shim.service
if [ "$slskd_integrated" = true ]; then
  systemctl restart slskd.service
fi
systemctl restart octo.service

server_ip="$(detect_server_ip)"
echo
echo "完成。打开 http://${server_ip}:5274/admin 创建管理员。"
echo "播放器：http://${server_ip}:5274/player/"
if [ "$slskd_integrated" = true ]; then
  if [ -n "$slskd_api_pass" ]; then
    echo "slskd：http://${server_ip}:5030（用户名 ${slskd_api_user:-slskd}；密码 ${slskd_api_pass}）"
    echo "       同一个密码也写在 /etc/octo/octo.env 的 Soulseek__Password"
  else
    echo "slskd：http://${server_ip}:5030（用户名 slskd；密码见 /etc/octo/octo.env 的 Soulseek__Password）"
  fi
  if [ "$soulseek_configured" != true ]; then
    echo "Soulseek 账号还未填写；Octo 已通过 API 自动接好 slskd，下载会先试 Soulseek、失败回退 YouTube。"
    echo "在 slskd 页面填上 Soulseek 账号并保存后，Soulseek 下载就会开始工作。"
  else
    echo "Soulseek 已接好；下载先试 Soulseek，失败回退 YouTube。"
  fi
fi
echo "查看日志：journalctl -u octo -f"
if [ "$slskd_integrated" = true ]; then
  echo "        slskd：journalctl -u slskd -f"
  echo "停止服务：systemctl stop octo octo-yt-dlp-shim slskd"
else
  echo "停止服务：systemctl stop octo octo-yt-dlp-shim"
fi
