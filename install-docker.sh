#!/usr/bin/env bash
# Soulcold 旧版 Docker 安装程序（不推荐使用）。
#  本脚本只用于 Docker Compose 部署；原生 Linux 安装请使用：
#  deploy/native/install-soulcold.sh
#  本脚本提示所需配置，校验输入，写入 .env，并启动 Docker Compose 堆栈。
#  幂等：重新运行会保留已有值。
set -euo pipefail

cd "$(dirname "$0")"
echo "警告：install-docker.sh 是旧版 Docker 安装器；原生 Linux 推荐使用 deploy/native/install-soulcold.sh。" >&2

# ─────────────────────────────────────────────────────────────────
# Helpers
# ─────────────────────────────────────────────────────────────────
bold()  { printf "\033[1m%s\033[0m\n" "$*"; }
green() { printf "\033[32m%s\033[0m\n" "$*"; }
red()   { printf "\033[31m%s\033[0m\n" "$*"; }
yellow() { printf "\033[33m%s\033[0m\n" "$*"; }
dim()   { printf "\033[2m%s\033[0m\n" "$*"; }

ask() {
  local prompt="$1" default="${2-}" reply
  if [ -n "$default" ]; then
    read -rp "$prompt [$default]: " reply
    echo "${reply:-$default}"
  else
    read -rp "$prompt: " reply
    echo "$reply"
  fi
}

ask_secret() {
  local prompt="$1" default="${2-}" reply
  if [ -n "$default" ]; then
    read -rsp "$prompt [keep existing]: " reply; echo >&2
    echo "${reply:-$default}"
  else
    read -rsp "$prompt: " reply; echo >&2
    echo "$reply"
  fi
}

ask_yn() {
  local prompt="$1" default="${2:-n}" reply
  while true; do
    read -rp "$prompt [y/n] (default: $default): " reply
    reply="${reply:-$default}"
    case "$reply" in
      [yY]|[yY][eE][sS]) return 0;;
      [nN]|[nN][oO])     return 1;;
      *) red "请回答 y 或 n";;
    esac
  done
}

random_password() {
  local len="${1:-24}" out="" chunk="" tries=0
  while [ "${#out}" -lt "$len" ]; do
    tries=$((tries + 1))
    if [ "$tries" -gt 32 ]; then
      red "  无法生成随机密码。" >&2
      return 1
    fi
    if command -v openssl >/dev/null 2>&1; then
      chunk="$(openssl rand -base64 "$len" | LC_ALL=C tr -dc 'A-Za-z0-9')" || return 1
    else
      chunk="$(dd if=/dev/urandom bs=256 count=1 2>/dev/null | LC_ALL=C tr -dc 'A-Za-z0-9')" || return 1
    fi
    out+="$chunk"
  done
  printf '%s\n' "${out:0:$len}"
}

#  将路径参数解析为绝对路径（句柄 ~、相对、缺少尾随斜杠）。
abs_path() {
  local p="$1"
  #  展开领先~
  case "$p" in "~"*) p="${HOME}${p#~}";; esac
  #  如果存在，则使用realpath；否则与 $PWD 组合。
  if [ -e "$p" ]; then
    (cd "$p" 2>/dev/null && pwd) || readlink -f "$p" 2>/dev/null || echo "$p"
  else
    case "$p" in /*) echo "$p";; *) echo "$PWD/${p#./}";; esac
  fi
}

# ─────────────────────────────────────────────────────────────────
#  先决条件：Docker + Compose v2
# ─────────────────────────────────────────────────────────────────
require_docker() {
  if ! command -v docker >/dev/null 2>&1; then
    red "Docker 未安装。首先安装Docker引擎："
    echo "    https://docs.docker.com/engine/install/"
    exit 1
  fi
  if ! docker info >/dev/null 2>&1; then
    red "Docker 已安装，但守护进程未运行，或者你的用户无法访问它。"
    echo "  • Linux：启动守护进程：sudo systemctl start docker"
    echo "  • Linux：将自己添加到docker组：sudo usermod -aG docker \$USER（然后注销+重新登录）"
    echo "  • Mac/Win：打开 Docker Desktop 并等待其完成启动"
    exit 1
  fi
  if ! docker compose version >/dev/null 2>&1; then
    red "Docker Compose v2 不可用。"
    if command -v docker-compose >/dev/null 2>&1; then
      yellow "  你有旧的「docker-compose」（v1）。 Soulcold 需要集成的「docker compose」（v2）。"
      echo  "  更新 Docker 引擎 — v2 内置：https://docs.docker.com/compose/install/"
    else
      echo "  安装说明：https://docs.docker.com/compose/install/"
    fi
    exit 1
  fi
}

# ─────────────────────────────────────────────────────────────────
#  验证探针（非致命 - 警告但继续）
# ─────────────────────────────────────────────────────────────────
probe_navidrome() {
  local url="$1"
  local code
  code=$(curl -sS -m 5 -o /dev/null -w '%{http_code}' "${url%/}/rest/ping?u=probe&p=probe&v=1.16.1&c=octo-installer&f=json" 2>/dev/null || echo "000")
  if [ "$code" = "200" ]; then
    green "  ✓ 在 $url 到达 Navidrome"
    return 0
  elif [ "$code" = "000" ]; then
    yellow "  ⚠ 无法到达 $url — 检查 URL 是否正确并且 Navidrome 正在运行"
    return 1
  else
    yellow "  ⚠ 从 $url 获取 HTTP $code — URL 可以访问，但看起来不像 Navidrome"
    return 1
  fi
}

probe_lastfm() {
  local key="$1"
  [ -z "$key" ] && return 0
  local body
  body=$(curl -sS -m 5 "https://ws.audioscrobbler.com/2.0/?method=track.getInfo&artist=cher&track=believe&api_key=$key&format=json" 2>/dev/null || echo "")
  if grep -q '"track"' <<< "$body"; then
    green "  ✓ Last.fm API 密钥有效"
    return 0
  elif grep -qE '"error":(10|26)' <<< "$body"; then
    yellow "  ⚠ Last.fm 拒绝了该密钥（无效、已暂停或该帐户没有 Last.fm Pro）。搜索将使用 Deezer； Last.fm 电台和记录播放保持关闭。"
    return 1
  else
    yellow "  ⚠ 无法验证 Last.fm 密钥（网络问题？）。无论如何继续。"
    return 1
  fi
}

# ─────────────────────────────────────────────────────────────────
#  加载现有的 .env（如果存在），以便重新运行保留值
# ─────────────────────────────────────────────────────────────────
#  对于以下问题，EXISTING 保留每个值并去掉引号。
#  OLD_LINE 准确地保留每一行，因此重写可以将其放回原处。
declare -A EXISTING OLD_LINE
OLD_KEYS=()
#  此运行是否更新安装：在此处设置，因为下面的 `cat > .env` 清空了文件
#  在其 $(...) 部分运行之前。
HAD_ENV=false
if [ -f .env ]; then
  HAD_ENV=true
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%$'\r'}"
    [[ "$line" =~ ^([A-Za-z_][A-Za-z0-9_]*)=(.*)$ ]] || continue
    k="${BASH_REMATCH[1]}"; v="${BASH_REMATCH[2]}"
    v="${v%\"}"; v="${v#\"}"
    [ -n "${OLD_LINE[$k]+set}" ] || OLD_KEYS+=("$k")
    EXISTING[$k]="$v"
    OLD_LINE[$k]="$line"
  done < .env
fi
#  设置的旧值，或旧 .env 没有时给出的默认值。
existing() { local v="${EXISTING[$1]-}"; echo "${v:-${2-}}"; }
#  安装程序不会询问的设置的整个 .env 行：旧行
#  当有一个时，因此手动更改的值在重新运行后仍然存在。
setting() {
  if [ -n "${OLD_LINE[$1]+set}" ]; then echo "${OLD_LINE[$1]}"; else echo "$1=$2"; fi
}
#  歌词下载：有的时候的老台词；首次安装时，打开；更新时
#  没有线条，什么也没有，所以歌词继续正常工作（LYRICS_FETCH 后未设置）。
lyrics_block() {
  local line
  if [ -n "${OLD_LINE[LYRICS_BESIDE_DOWNLOADS]+set}" ]; then
    line="${OLD_LINE[LYRICS_BESIDE_DOWNLOADS]}"
  elif [ "$HAD_ENV" = false ]; then
    line="LYRICS_BESIDE_DOWNLOADS=true"
  else
    return 0
  fi
  printf '\n# === Lyrics ===\n%s\n' "$line"
}

# ─────────────────────────────────────────────────────────────────
# Run
# ─────────────────────────────────────────────────────────────────
clear 2>/dev/null || true   # a terminal without the capability (TERM=dumb, CI) must not end the install
bold "═══════════════════════════════════════════════════════════"
bold "  Soulcold·安装程序"
bold "═══════════════════════════════════════════════════════════"
echo
echo "在一个 Docker Compose 堆栈中设置你自己的音乐服务：Soulcold"
echo "（内置 OpenSubsonic 音乐服务器、网络播放器、搜索、电台和"
echo "下载）、yt-dlp shim 和 slskd。"
echo
echo "你需要方便的东西："
echo "  • 你在本机上的音乐目录"
echo "  • 或者，现有的Navidrome 地址（如果你希望在其前面添加Soulcold）"
echo "• 免费的Last.fm API 密钥（可选）：https://www.last.fm/api/account/create"
echo "  • 免费的Soulseek (slsknet.org) 帐户（可选）；没有一个，心从YouTube下载"
echo "  • （可选）现有 Lidarr 服务器"
echo
require_docker
green "✓ Docker + Compose v2 就绪"
echo

# ─────────────────────────────────────────────────────────────────
#  音乐服务器模式（默认内置 Soulcold；保留现有 Navidrome）
# ─────────────────────────────────────────────────────────────────
bold "──── 你的音乐服务器──────────────────────────────────────"
echo "  Soulcold 包括其自己的 OpenSubsonic 音乐服务器、帐户和网络播放器。"
echo "  新安装独立运行，无需单独的 Navidrome 容器。"
EXISTING_MODE="$(existing SERVER_MODE)"
EXISTING_URL="$(existing SUBSONIC_URL)"
EXISTING_PROFILES="$(existing COMPOSE_PROFILES)"
STARTER=false
NAVIDROME_ADMIN_PASSWORD="$(existing NAVIDROME_ADMIN_PASSWORD)"
SUBSONIC_ADMIN_USERNAME="$(existing SUBSONIC_ADMIN_USERNAME)"
SUBSONIC_ADMIN_PASSWORD="$(existing SUBSONIC_ADMIN_PASSWORD)"
SUBSONIC_URL=""
SERVER_MODE="Octo"

if [ "$EXISTING_URL" = "http://navidrome:4533" ] || [[ ",$EXISTING_PROFILES," == *",navidrome,"* ]]; then
  if ask_yn "  保留现有的启动堆栈 Navidrome 容器吗？" "y"; then
    STARTER=true
    SERVER_MODE="Navidrome"
    SUBSONIC_URL="http://navidrome:4533"
    if [ -z "$NAVIDROME_ADMIN_PASSWORD" ]; then
      NAVIDROME_ADMIN_PASSWORD="$(random_password)"
      green "  ✓ 为 Navidrome 的管理员用户生成密码（保存在 .env 中）"
    fi
    SUBSONIC_ADMIN_USERNAME="admin"
    SUBSONIC_ADMIN_PASSWORD="$NAVIDROME_ADMIN_PASSWORD"
    green "  ✓ 将起始堆栈 Navidrome 保留在 Soulcold 旁边"
  else
    green "  ✓ 使用Soulcold的内置音乐服务器（你可以在管理仪表板中迁移navidrome.db）"
  fi
elif [ "$HAD_ENV" = true ] && [ -z "$EXISTING_MODE" ] && [ -z "$EXISTING_URL" ]; then
  SERVER_MODE="Navidrome"
  green "  ✓ 保持 Navidrome 模式，因为这个安装有它（它的 .env 名称还没有音乐服务器）"
  echo "    在仪表板的音乐服务器页面上输入你的 Navidrome 地址，或从该地址移至 Soulcold 自己的服务器。"
else
  HAVE_NAVIDROME_DEFAULT="n"
  if [ "$EXISTING_MODE" = "Navidrome" ] || { [ -n "$EXISTING_URL" ] && [ "$EXISTING_URL" != "http://navidrome:4533" ]; }; then
    HAVE_NAVIDROME_DEFAULT="y"
  fi
  if ask_yn "  你想连接到现有的 Navidrome 服务器吗？" "$HAVE_NAVIDROME_DEFAULT"; then
    SERVER_MODE="Navidrome"
    echo
    while true; do
      SUBSONIC_URL=$(ask "Navidrome URL" "$(existing SUBSONIC_URL "http://192.168.1.10:4533")")
      #  localhost 陷阱：容器默认无法到达主机的环回
      if [[ "$SUBSONIC_URL" =~ ^https?://(localhost|127\.0\.0\.1) ]]; then
        yellow "  ⚠ Soulcold 容器内的「localhost」将无法到达主机上的 Navidrome。"
        echo  "    使用你机器的 LAN IP（例如 http://192.168.1.10:4533）或特殊主机："
        echo  "      • Mac/Windows：http://host.docker.internal:4533"
        echo  "      • Linux：使用 LAN IP，或添加 'extra_hosts' 组成"
        if ask_yn "  继续那个URL吗？" "n"; then break; fi
        echo
        continue
      fi
      if probe_navidrome "$SUBSONIC_URL"; then break; fi
      if ask_yn "  继续这个URL吗？" "n"; then break; fi
      echo
    done
  else
    SERVER_MODE="Octo"
    green "  ✓ 使用Soulcold的内置音乐服务器和网络播放器（无需Navidrome）"
  fi
fi
#  上面的答案仅决定导航场配置文件，以及下面的 Mornye 问题
#  斑点一号；旧的 .env 命名的任何其他配置文件都会保留（旧的声音是无害的：
#  octo-sonic 不再需要配置文件）。
profiles=()
MORNYE_WAS_ON=false
IFS=',' read -r -a old_profiles <<< "$(existing COMPOSE_PROFILES)"
for p in "${old_profiles[@]}"; do
  p="${p// /}"
  [ "$p" = spotiflac ] && MORNYE_WAS_ON=true
  if [ -n "$p" ] && [ "$p" != navidrome ] && [ "$p" != spotiflac ]; then profiles+=("$p"); fi
done
[ "$STARTER" = true ] && profiles+=(navidrome)
echo

DOWNLOAD_PATH_RAW=$(ask "该主机上的音乐目录（下载将登陆的位置）" \
  "$(existing DOWNLOAD_PATH "./downloads")")
DOWNLOAD_PATH=$(abs_path "$DOWNLOAD_PATH_RAW")
if [ "$DOWNLOAD_PATH" != "$DOWNLOAD_PATH_RAW" ]; then
  dim "  解析为绝对：$DOWNLOAD_PATH"
fi
mkdir -p "$DOWNLOAD_PATH" 2>/dev/null || {
  red "  无法创建 $DOWNLOAD_PATH — 选择一个可以写入的位置（或使用 sudo 运行）。"
  exit 1
}
if [ ! -w "$DOWNLOAD_PATH" ]; then
  red "$DOWNLOAD_PATH 不可写。选择不同的位置或修复权限。"
  exit 1
fi
green "  ✓ $DOWNLOAD_PATH 已准备好"
echo

# ─────────────────────────────────────────────────────────────────
# Last.fm
# ─────────────────────────────────────────────────────────────────
bold "──── Last.fm（电台+发现的力量）──────────────────────"
echo "  在 https://www.last.fm/api/account/create 获取密钥（从 2026 年 12 月 1 日起，需要 Last.fm Pro）"
echo "  （留空以跳过：搜索使用 Deezer、Last.fm 电台和乱码保持关闭）"
LASTFM_API_KEY=$(ask_secret "Last.fm API 密钥" "$(existing LASTFM_API_KEY)")
[ -n "$LASTFM_API_KEY" ] && probe_lastfm "$LASTFM_API_KEY" || true
echo

# ─────────────────────────────────────────────────────────────────
# Soulseek
# ─────────────────────────────────────────────────────────────────
bold "──── Soulseek (当你喜欢一首歌时下载) ──────────────"
echo "  在 https://www.slsknet.org/news/node/1 免费注册"
echo "  这些是你的 Soulseek-网络凭据； slskd 使用它们来登录。"
if [ -z "$(existing SLSKD_SOULSEEK_USERNAME)" ]; then
  echo "  （将用户名留空以跳过Soulseek：红心然后从YouTube下载）"
fi
SLSKD_SOULSEEK_USERNAME=$(ask "你的 Soulseek 用户名" "$(existing SLSKD_SOULSEEK_USERNAME)")
#  登录 slskd 也保留自己的设置计数：slskd 在环境之前读取其 yml。
SLSKD_YML="$(existing SLSKD_STATE_DIR slskd-state)/slskd.yml"
YML_NAME=""
YML_UNREADABLE=false
if [ -e "$SLSKD_YML" ]; then
  if [ -r "$SLSKD_YML" ]; then
    YML_NAME="$(awk '/^soulseek:/{s=1;next} /^[^[:space:]#]/{s=0} s && /^  username:/{sub(/^  username:[[:space:]]*/,""); gsub(/["'\'']/,""); print; exit}' "$SLSKD_YML" || true)"
    [ -n "${YML_NAME#\~}" ] || YML_NAME=""
  else
    YML_UNREADABLE=true
  fi
fi
HAS_LOGIN=false
if [ -n "$SLSKD_SOULSEEK_USERNAME" ] || [ -n "$YML_NAME" ] || [ "$YML_UNREADABLE" = true ]; then
  HAS_LOGIN=true
fi
if [ "$YML_UNREADABLE" = true ] && [ -z "$SLSKD_SOULSEEK_USERNAME" ]; then
  dim "  无法读取 slskd 自己的设置 ($SLSKD_YML)，因此 Soulseek 保持打开状态。"
fi
SLSKD_SOULSEEK_PASSWORD="$(existing SLSKD_SOULSEEK_PASSWORD)"
if [ -n "$SLSKD_SOULSEEK_USERNAME" ]; then
  SLSKD_SOULSEEK_PASSWORD=$(ask_secret "你的 Soulseek 密码" "$SLSKD_SOULSEEK_PASSWORD")
fi
SLSKD_SHARE_LIBRARY="$(existing SLSKD_SHARE_LIBRARY false)"
if [ "$HAS_LOGIN" = true ]; then
  echo
  echo "  Soulseek 在共享上运行：许多用户不会将文件发送给"
  echo "  不分享任何内容。 slskd 可以以只读方式共享你的音乐文件夹"
  echo "  一次上传 4 个。你可以稍后在仪表板上打开或关闭它"
  echo "  Soulseek页。"
  SHARE_DEFAULT="y"
  [ "$(existing SLSKD_SHARE_LIBRARY)" = "false" ] && SHARE_DEFAULT="n"
  if ask_yn "  在 Soulseek 上分享你的音乐库？" "$SHARE_DEFAULT"; then
    SLSKD_SHARE_LIBRARY=true
    echo "  将路由器上的 TCP 端口 50300 转发到这台计算机，以便人们可以"
    echo "  连接。切勿转发 5030。"
  else
    SLSKD_SHARE_LIBRARY=false
  fi
fi
#  Soulseek 开启或关闭：关闭且无需登录；一个手动关闭，而登录保持关闭状态。
if [ "$HAS_LOGIN" = false ]; then
  SLSKD_ENABLED=false
elif [ "$(existing SLSKD_ENABLED)" = "false" ] && [ -n "$(existing SLSKD_SOULSEEK_USERNAME)$YML_NAME" ]; then
  SLSKD_ENABLED=false
else
  SLSKD_ENABLED=true
fi
echo

# ─────────────────────────────────────────────────────────────────
# 可选 Mornye (SpotiFLAC)
# ─────────────────────────────────────────────────────────────────
bold "──── Mornye（可选：歌曲Soulseek没有）────────"
echo "  Soulcold可以询问你自己的Mornye服务器（以前的SpotiFLAC），启动"
echo "  在Soulcold旁边。 Mornye 不带任何扩展：它会安装你的扩展"
echo "  扩展注册表列表。第一次下载它的镜像大约2GB。"
MORNYE_DEFAULT="n"
[ "$MORNYE_WAS_ON" = true ] && MORNYE_DEFAULT="y"
MORNYE_ON=false
if ask_yn "  设置Mornye？" "$MORNYE_DEFAULT"; then MORNYE_ON=true; fi
MORNYE_LINES=""
if [ "$MORNYE_ON" = true ]; then
  profiles+=(spotiflac)
  if [ "$MORNYE_WAS_ON" = true ]; then
    #  已经设置完毕：线路保持原样。
    MORNYE_LINES="$(setting SPOTIFLAC_ENABLED true)
$(setting SPOTIFLAC_URL http://spotiflac:8000)
$(setting SPOTIFLAC_WEB_TOKEN "")
$(setting SPOTIFLAC_REGISTRIES "")"
  else
    SPOTIFLAC_REGISTRIES=$(ask "你的扩展注册表地址（空白：稍后在 .env 中设置 SPOTIFLAC_REGISTRIES）" "$(existing SPOTIFLAC_REGISTRIES)")
    [ -n "$SPOTIFLAC_REGISTRIES" ] || yellow "  在 .env 中设置 SPOTIFLAC_REGISTRIES 之前，Mornye 不会安装任何扩展。"
    SPOTIFLAC_WEB_TOKEN="$(existing SPOTIFLAC_WEB_TOKEN)"
    if [ -z "$SPOTIFLAC_WEB_TOKEN" ]; then
      SPOTIFLAC_WEB_TOKEN="$(random_password 48)"
      green "  ✓ 生成 Mornye 的网络令牌（在 .env 中保存为 SPOTIFLAC_WEB_TOKEN）"
    fi
    MORNYE_LINES="SPOTIFLAC_ENABLED=true
SPOTIFLAC_URL=http://spotiflac:8000
SPOTIFLAC_WEB_TOKEN=\"$SPOTIFLAC_WEB_TOKEN\"
SPOTIFLAC_REGISTRIES=\"$SPOTIFLAC_REGISTRIES\""
  fi
elif [ "$MORNYE_WAS_ON" = true ]; then
  #  现在关闭：Soulcold 不再询问该堆栈运行的 Mornye；在其他地方运行的一个保持不变。
  old_url="$(existing SPOTIFLAC_URL)"
  old_host="${old_url#*://}"
  old_host="${old_host%%[:/]*}"
  if [ "${old_host,,}" = spotiflac ]; then
    MORNYE_LINES="SPOTIFLAC_ENABLED=false"
  fi
fi
COMPOSE_PROFILES="$(IFS=,; echo "${profiles[*]}")"
echo

# ─────────────────────────────────────────────────────────────────
#  可选 Lidarr 红心下载源
# ─────────────────────────────────────────────────────────────────
bold "─── 红心下载源 ──────────────────────────────────"
#  仪表板自己的设置文件优于 .env：它管理的内容在那里发生了变化。
CFG_JSON="$(existing OCTO_CONFIG_DIR octo-config)/settings.json"
dashboard_has() { [ -r "$CFG_JSON" ] && grep -q "\"$1\"" "$CFG_JSON"; }
#  四个来源之一，从 1-4 或任何情况下的名称，带或不带空格、- 或 _。
normalize_source() {
  local v="${1,,}"
  v="${v//[_ -]/}"
  case "$v" in
    1|soulseek) echo Soulseek ;;
    2|youtube) echo YouTube ;;
    3|soulseekthenyoutube) echo SoulseekThenYouTube ;;
    4|lidarr) echo Lidarr ;;
    *) echo "" ;;
  esac
}
needs_soulseek() { [ "$1" = Soulseek ] || [ "$1" = SoulseekThenYouTube ]; }
#  关闭 Soulseek 后，Soulseek 步骤由 Mornye 独自完成；两者都没有，什么也没有。
SOULSEEK_USABLE=false
{ [ "$SLSKD_ENABLED" = true ] || [ "$MORNYE_ON" = true ]; } && SOULSEEK_USABLE=true
OLD_SOURCE="$(normalize_source "$(existing DOWNLOAD_SOURCE)")"
SOURCE_DEFAULT="$OLD_SOURCE"
if [ -z "$SOURCE_DEFAULT" ] || { [ "$SLSKD_ENABLED" = false ] && needs_soulseek "$SOURCE_DEFAULT"; }; then
  if [ "$SLSKD_ENABLED" = true ]; then
    SOURCE_DEFAULT=Soulseek
  elif [ "$MORNYE_ON" = true ]; then
    SOURCE_DEFAULT=SoulseekThenYouTube
  else
    SOURCE_DEFAULT=YouTube
  fi
  if [ -n "$OLD_SOURCE" ] && [ "$OLD_SOURCE" != "$SOURCE_DEFAULT" ]; then
    yellow "  Soulseek 已关闭，因此默认值现在为 $SOURCE_DEFAULT 而不是 $OLD_SOURCE。"
  fi
fi
if dashboard_has HeartDownloadSources; then
  DOWNLOAD_SOURCE="$(existing DOWNLOAD_SOURCE "$SOURCE_DEFAULT")"
  dim "  红心下载优先级在仪表板的「播放源与红心」中管理；请在那里修改。"
  [ "$SOULSEEK_USABLE" = true ] || yellow "  Soulseek 已关闭：请确保「播放源与红心」中已启用 YouTube。"
else
  if [ "$SLSKD_ENABLED" = true ] && [ "$MORNYE_ON" = true ]; then
    first="Soulseek，配合你的 Mornye"
  elif [ "$SLSKD_ENABLED" = true ]; then
    first="Soulseek"
  elif [ "$MORNYE_ON" = true ]; then
    first="仅 Mornye（Soulseek 已关闭）"
  else
    first="Soulseek（已关闭：未填写 Soulseek 用户名）"
  fi
  echo "  1 $first"
  echo "  2 YouTube：YouTube自己的音频，无需帐户"
  echo "  3 Soulseek 然后 YouTube：先用 Soulseek，它没有时再用 YouTube"
  echo "  4 Lidarr：你现有的Lidarr服务器；总是获取完整专辑"
  echo "  稍后可在仪表板的「播放源与红心」中修改顺序。"
  while true; do
    DOWNLOAD_SOURCE="$(normalize_source "$(ask "红心下载来源（1-4）" "$SOURCE_DEFAULT")")"
    if [ -z "$DOWNLOAD_SOURCE" ]; then
      red "  请回答1、2、3或4"
      continue
    fi
    if [ "$SOULSEEK_USABLE" = false ] && needs_soulseek "$DOWNLOAD_SOURCE"; then
      yellow "  Soulseek 已关闭（未给出 Soulseek 用户名）：选择 2 或 4，或使用用户名重新运行。"
      continue
    fi
    break
  done
fi
LIDARR_URL="$(existing LIDARR_URL)"
LIDARR_API_KEY="$(existing LIDARR_API_KEY)"
LIDARR_ROOT_FOLDER_PATH="$(existing LIDARR_ROOT_FOLDER_PATH)"
LIDARR_QUALITY_PROFILE_ID="$(existing LIDARR_QUALITY_PROFILE_ID "0")"
LIDARR_METADATA_PROFILE_ID="$(existing LIDARR_METADATA_PROFILE_ID "0")"
LIDARR_COMPLETION_MODE="$(existing LIDARR_COMPLETION_MODE "Accepted")"
LIDARR_IMPORT_TIMEOUT_SECONDS="$(existing LIDARR_IMPORT_TIMEOUT_SECONDS "1800")"
LIDARR_KEEPS_ALBUMS="$(existing LIDARR_KEEPS_ALBUMS "false")"
if [ "${DOWNLOAD_SOURCE,,}" = "lidarr" ]; then
  echo "  Lidarr 必须已经有可用的索引器和下载客户端。"
  LIDARR_URL=$(ask "Lidarr URL（可从 Soulcold 容器访问）" "$LIDARR_URL")
  LIDARR_API_KEY=$(ask_secret "Lidarr API 密钥" "$LIDARR_API_KEY")
  dim "  启动后，在 Soulcold 的管理 UI 中选择 Lidarr 根文件夹和配置文件。"
fi
echo

# ─────────────────────────────────────────────────────────────────
#  AcousID 用户密钥
# ─────────────────────────────────────────────────────────────────
bold "─── AcoustID（证明每次下载都是你听到的歌曲）─"
ACOUSTID_USER_KEY="$(existing ACOUSTID_USER_KEY)"
if dashboard_has AcoustIdUserApiKey; then
  dim "  你的 AcoustID 密钥在仪表板上进行管理（Soulseek，验证下载）：在那里粘贴密钥或使用 Connect AcoustID。"
else
  echo "  从 2027 年 1 月 1 日起，AcoustID 需要你自己的免费密钥。登录于"
  echo "  https://acoustid.org/api-key 获取一个，或稍后连接你的帐户"
  echo "  仪表板：Soulseek，验证下载，连接 AcoustID。"
  ACOUSTID_USER_KEY=$(ask_secret "AcoustID 用户密钥（空白：稍后在仪表板上连接 AcoustID）" "$ACOUSTID_USER_KEY")
fi
echo

# ─────────────────────────────────────────────────────────────────
#  存储/布局（保持简单的默认值可见）
# ─────────────────────────────────────────────────────────────────
bold "──── 储存/布局────────────────────────────────────────"
normalize_storage_mode() {
  local v="${1,,}"
  v="${v//[[:space:]_-]/}"
  case "$v" in
    1|stream) echo Stream ;;
    2|permanent) echo Permanent ;;
    3|cache) echo Cache ;;
    *) echo "" ;;
  esac
}
normalize_folder_structure() {
  local v="${1,,}"
  v="${v//[[:space:]_-]/}"
  case "$v" in
    1|flat) echo Flat ;;
    2|byartist) echo ByArtist ;;
    3|organized) echo Organized ;;
    4|custom) echo Custom ;;
    *) echo "" ;;
  esac
}
STORAGE_DEFAULT="$(normalize_storage_mode "$(existing STORAGE_MODE)")"
STORAGE_DEFAULT="${STORAGE_DEFAULT:-Stream}"
echo "  1 流：播放库外的歌曲；星一即可下载（推荐）"
echo "  2 永久：下载你播放的每首歌曲"
echo "  3 缓存：保留你播放的歌曲一段时间，然后清理它们"
while true; do
  STORAGE_MODE="$(normalize_storage_mode "$(ask "存储方式（1-3）" "$STORAGE_DEFAULT")")"
  if [ -z "$STORAGE_MODE" ]; then
    red "  请回答1、2或3"
    continue
  fi
  break
done
echo
FOLDER_DEFAULT="$(normalize_folder_structure "$(existing FOLDER_STRUCTURE)")"
FOLDER_DEFAULT="${FOLDER_DEFAULT:-Flat}"
echo "  1 Flat：Artist - Title.flac，全部位于一个文件夹中（更易于浏览）"
echo "  2 ByArtist：Artist/Title.flac，每个艺术家一个文件夹"
echo "  3 组织：艺术家/专辑/01 - Title.flac"
echo "  4 自定义：你自己的布局，稍后在仪表板上设置（库文件夹、文件布局）"
while true; do
  FOLDER_STRUCTURE="$(normalize_folder_structure "$(ask "文件夹布局 (1-4)" "$FOLDER_DEFAULT")")"
  if [ -z "$FOLDER_STRUCTURE" ]; then
    red "  请回答1、2、3或4"
    continue
  fi
  break
done
echo

#  slskd Web UI 管理 — 首次运行时自动生成，重新运行时保留
SLSKD_USERNAME="$(existing SLSKD_USERNAME "admin")"
SLSKD_PASSWORD="$(existing SLSKD_PASSWORD)"
if [ -z "$SLSKD_PASSWORD" ]; then
  SLSKD_PASSWORD="$(random_password)"
  green "  ✓ 生成随机 slskd Web 管理员密码（保存在 .env 中）"
fi

#  端口 .env 设置：音乐应用程序使用的端口，以及仪表板自己的端口（空白或 0：它
#  共享 Soulcold 的端口）。两条线路都像任何未询问的线路一样重新运行。
OCTO_PORT="$(existing OCTO_PORT 5274)"
ADMIN_PORT="$(existing ADMIN_PORT 0)"
SPLIT=false
if [[ "$ADMIN_PORT" =~ ^[0-9]+$ ]] && [ "$ADMIN_PORT" -gt 0 ]; then SPLIT=true; fi
DASHBOARD_PORT="$OCTO_PORT"
[ "$SPLIT" = false ] || DASHBOARD_PORT="$ADMIN_PORT"

# ─────────────────────────────────────────────────────────────────
#  写入.env
# ─────────────────────────────────────────────────────────────────
echo
bold "──── 写入.env ────────────────────────────────────────────"
cat > .env <<EOF
#  由 install-docker.sh 生成 — 重新运行脚本以更新值。
#  http://<host>:${DASHBOARD_PORT}/admin/ 的管理 UI 还可以实时编辑设置。
#  重新运行会将未询问的每一行保留在此处，包括你添加的行。

#  ===必填===
SERVER_MODE=$SERVER_MODE
SUBSONIC_URL=$SUBSONIC_URL
DOWNLOAD_PATH=$DOWNLOAD_PATH
#  Soulcold 使用 Navidrome 管理员登录进行重新扫描和自身检查。
SUBSONIC_ADMIN_USERNAME=$SUBSONIC_ADMIN_USERNAME
SUBSONIC_ADMIN_PASSWORD="$SUBSONIC_ADMIN_PASSWORD"

#  === 入门堆栈（Navidrome 在 Soulcold 旁边开始）===
COMPOSE_PROFILES=$COMPOSE_PROFILES
NAVIDROME_ADMIN_PASSWORD="$NAVIDROME_ADMIN_PASSWORD"

#  === 最后.fm ===
LASTFM_API_KEY=$LASTFM_API_KEY
$(setting LASTFM_ENABLE_RADIO true)
$(setting LASTFM_RADIO_TRACK_COUNT 50)
$(setting LASTFM_RADIO_CACHE_HOURS 24)
$(setting LASTFM_ENABLE_PERSONALIZED_STATIONS true)
$(setting LASTFM_ENABLE_DISCOVERY_STATIONS true)
$(setting LASTFM_EXPOSE_AS_PLAYLISTS true)
$(setting LASTFM_EXPOSE_AS_STREAMS true)
$(setting LASTFM_RADIO_STREAM_BITRATE_KBPS 192)
$(setting LASTFM_HISTORY_RETENTION_DAYS 90)
$(setting LASTFM_DISCOVERY_PERCENT 35)
$(setting LASTFM_REFRESH_INTERVAL_HOURS 12)
$(setting LASTFM_MINIMUM_PLAYS 10)

#  === Soulseek (slskd) ===
SLSKD_USERNAME=$SLSKD_USERNAME
SLSKD_PASSWORD=$SLSKD_PASSWORD
$(setting SLSKD_SEARCH_WAIT_SECONDS 6)
$(setting SLSKD_MIN_FILE_SIZE_BYTES 5242880)
$(setting SLSKD_PREFERRED_EXTENSION flac)
$(setting SLSKD_DOWNLOAD_TIMEOUT_SECONDS 180)
SLSKD_SOULSEEK_USERNAME=$SLSKD_SOULSEEK_USERNAME
SLSKD_SOULSEEK_PASSWORD="$SLSKD_SOULSEEK_PASSWORD"
SLSKD_SHARE_LIBRARY=$SLSKD_SHARE_LIBRARY
#  Soulseek 开启或关闭；当未设置 Soulseek 登录时关闭。
SLSKD_ENABLED=$SLSKD_ENABLED

#  ===现有 Lidarr（可选）===
LIDARR_URL=$LIDARR_URL
LIDARR_API_KEY=$LIDARR_API_KEY
LIDARR_ROOT_FOLDER_PATH=$LIDARR_ROOT_FOLDER_PATH
LIDARR_QUALITY_PROFILE_ID=$LIDARR_QUALITY_PROFILE_ID
LIDARR_METADATA_PROFILE_ID=$LIDARR_METADATA_PROFILE_ID
LIDARR_COMPLETION_MODE=$LIDARR_COMPLETION_MODE
LIDARR_IMPORT_TIMEOUT_SECONDS=$LIDARR_IMPORT_TIMEOUT_SECONDS
LIDARR_KEEPS_ALBUMS=$LIDARR_KEEPS_ALBUMS

#  === 存储/布局 ===
STORAGE_MODE=$STORAGE_MODE
$(setting DOWNLOAD_MODE Track)
DOWNLOAD_SOURCE=$DOWNLOAD_SOURCE
$(setting DOWNLOAD_ON_STAR true)
$(setting DOWNLOAD_ALBUM_ON_STAR true)
$(setting DOWNLOAD_ALBUM_ON_SONG_STAR false)
$(setting WAIT_FOR_LOSSLESS_ON_PLAY false)
FOLDER_STRUCTURE=$FOLDER_STRUCTURE
$(setting USE_LOCAL_STAGING false)
$(setting EXPLICIT_FILTER All)
$(setting CACHE_DURATION_HOURS 1)
$(setting ENABLE_EXTERNAL_PLAYLISTS false)

#  === AcoustID（你的用户密钥；或仪表板上的 Connect AcoustID）===
ACOUSTID_USER_KEY="$ACOUSTID_USER_KEY"

# === Mornye（可选）===
$MORNYE_LINES

#  === yt-dlp shim（默认即可）===
$(setting YTDLP_MAX_CONCURRENT 5)
$(setting YTDLP_SEARCH_CACHE_MAX 1024)
$(setting YTDLP_URL_CACHE_MAX 512)
$(setting YTDLP_URL_CACHE_TTL 3600)
$(setting YTDLP_PLAYER_CLIENT visionos)
$(lyrics_block)
EOF
#  旧的 .env 中的每一行都按原样返回：settings this installer
#  从不写入（LASTFM_API_SECRET、OCTO_CONFIG_DIR、后续版本添加的一个），
#  因此重新运行永远不会丢失用户设置的内容。
kept=()
for key in "${OLD_KEYS[@]}"; do
  grep -q "^$key=" .env || kept+=("${OLD_LINE[$key]}")
done
if [ "${#kept[@]}" -gt 0 ]; then
  printf '\n# === 从你原有的 .env 保留的配置 ===\n' >> .env
  printf '%s\n' "${kept[@]}" >> .env
fi
chmod 600 .env
green "✓ 编写.env (chmod 600)"
#  Mornye 关闭：它的容器和图像继续运行（遗漏的配置文件不会被 up -d 停止）。
if [ "$MORNYE_WAS_ON" = true ] && [ "$MORNYE_ON" = false ]; then
  mornye_image="$({ docker compose --profile spotiflac config --images spotiflac 2>/dev/null || true; } | awk 'NR==1{print}')"
  docker compose --profile spotiflac rm -sf spotiflac >/dev/null 2>&1 \
    || yellow "  ⚠ Mornye的容器未被移除；运行： docker compose --profile Spotiflac rm -sf Spotiflac"
  if [ -n "$mornye_image" ]; then
    docker image rm "$mornye_image" >/dev/null 2>&1 \
      || dim "  Mornye 的图像 $mornye_image 保留； docker image rm 可以释放大约 2 GB 的空间。"
  fi
fi

#  确保绑定安装目标存在，这样 docker 就不会创建 root 拥有的目标。
mkdir -p "$(existing OCTO_CONFIG_DIR octo-config)" "$(existing SLSKD_STATE_DIR slskd-state)"
#  家庭成员的音乐在这里不需要文件夹：Soulcold 将其保存在音乐文件夹中。
if [ "$STARTER" = true ]; then
  mkdir -p "$(existing NAVIDROME_DATA_DIR navidrome-data)"
fi
#  你自己的 Mornye (SpotiFLAC)，当其配置文件打开时（SPOTIFLAC_* 线保持原样）。
case ",${COMPOSE_PROFILES// /}," in
  *,spotiflac,*) mkdir -p "$(existing SPOTIFLAC_DATA_DIR spotiflac-data)" ;;
esac

# ─────────────────────────────────────────────────────────────────
#  图片+开始
# ─────────────────────────────────────────────────────────────────
#  Soulcold、yt-dlp shim 和 octo-sonic 随每个版本（amd64 和 arm64）一起发布，因此
#  它们是拉取的，而不是构建的：在小型机器上没有任何东西可以编译。 True 当拉动时给出什么
#  该文件夹的构建将：该文件夹的副本是其发布的版本。在主要方面，
#  发布版本之后的分支，或者你自己的更改可能会有所不同，因此它是从
#  文件夹，安装程序是这么说的。 .env 中的 OCTO_IMAGE_TAG 是用户自己的
#  图像的选择，并且在 git checkout 之外没有什么可比较的，所以两者都拉。
published_copy_matches() { # the folders the image is built from
  local release
  [ -z "$(existing OCTO_IMAGE_TAG)" ] || return 0
  release="$(folder_release)"
  [ -n "$release" ] && git rev-parse -q --verify "refs/tags/$release^{commit}" > /dev/null 2>&1 || return 0
  git diff --quiet "refs/tags/$release" -- "$@" 2> /dev/null
}

#  此文件夹包含的版本：VERSION 文件，或之前文件夹中的 octo/octo.csproj
#  有一个。
folder_release() {
  if [ -f VERSION ]; then
    tr -d ' \r\n' < VERSION
  else
    { sed -n 's:.*<InformationalVersion>\(.*\)</InformationalVersion>.*:\1:p' octo/octo.csproj 2>/dev/null || true; } | awk 'NR==1{print}'
  fi
}

#  Soulcold 的镜像是由什么构建的（Dockerfile 的 COPY 行）：Rust 板条箱（带有封面
#  设计和默认设置）、仪表板和图像。
OCTO_FILES=Dockerfile,Cargo.toml,Cargo.lock,crates,VERSION,wwwroot,Assets

echo
bold "──── 获取图像──────────────────────────────────────────"
build=()
for image in "octo:$OCTO_FILES" yt-dlp-shim:yt-dlp-shim octo-sonic:sonic; do
  service="${image%%:*}"
  IFS=, read -r -a folders <<< "${image#*:}"
  if ! published_copy_matches "${folders[@]}"; then
    echo "  $service 自发布以来发生了变化，因此它是从此文件夹构建的"
    build+=("$service-source")
  elif docker compose pull "$service"; then
    green "  ✓ 拉$service"
  else
    #  ghcr.io 没有网络，或者图像未发布：从文件夹构建它。
    yellow "  ⚠ 无法拉取 $service，因此它是从此文件夹构建的"
    build+=("$service-source")
  fi
done
if [ "${#build[@]}" -gt 0 ]; then
  case " ${build[*]} " in
    *" octo-source "* | *" octo-sonic-source "*)
      dim "  构建 ${build[*]}: Soulcold 和 octo-sonic 都是 Rust，所以第一次需要 5 到 15 分钟和大约 3 GB 内存。" ;;
    *) dim "  构建 ${build[*]}：第一次 2-3 分钟，重新运行约 10 秒。" ;;
  esac
  docker compose --profile source build "${build[@]}"
fi

#  Soulcold 的 Mornye 图像（spotiflac 服务）：每个 octo-mornye 标签，但此文件夹的标签除外
#  docker-compose.yml 名称，以及之前构建的未标记的左侧（标记为
#  app.octo.mornye=1)，无论 Spotiflac 配置文件是否打开。容器中的图像静止
#  使用停留，这里没有任何东西可以阻止安装。
remove_old_mornye() {
  local current image
  current="$({ docker compose --profile spotiflac config --images spotiflac 2>/dev/null || true; } | awk 'NR==1{print}')"
  [ -n "$current" ] || return 0
  for image in $({ docker image ls --format '{{.Repository}}:{{.Tag}}' octo-mornye 2>/dev/null || true; }); do
    case "$image" in "$current" | *:"<none>") continue ;; esac
    if docker image rm "$image" > /dev/null 2>&1; then
      dim "  删除了 $image，此版本不再运行"
    fi
  done
  docker image prune -f --filter label=app.octo.mornye=1 > /dev/null 2>&1 || true
}

echo
bold "──── 起始堆栈──────────────────────────────────────────"
# SPOTIFLAC_BUILD_REF 曾经选择构建 Mornye 提交撰写；现在没有人读它。
if [ -n "$(existing SPOTIFLAC_BUILD_REF)" ]; then
  yellow "  ⚠ SPOTIFLAC_BUILD_REF 不再被读取； Soulcold 的 Mornye 是 1.0.5。要运行另一个 Mornye，请设置 SPOTIFLAC_IMAGE。"
fi
#  Mornye（spotiflac 服务）不是 Soulcold 的：其图像未准备好的是
#  被遗漏了，所以Soulcold仍然开始。如果没有它的配置文件，这就是普通的 up -d 一直都是。
case ",${COMPOSE_PROFILES// /}," in
  *,spotiflac,*)
    if docker compose build spotiflac || {
      mornye_image="$({ docker compose config --images spotiflac 2>/dev/null || true; } | awk 'NR==1{print}')"
      [ -n "$mornye_image" ] && docker image inspect "$mornye_image" > /dev/null 2>&1
    }; then
      docker compose up -d
    else
      yellow "⚠ Mornye (spotiflac) 没有准备好，所以 Soulcold 在没有它的情况下开始。稍后运行 docker compose build spotiflac。"
      read -r -a keep <<< "$({ docker compose config --services || true; } | { grep -vx spotiflac || true; } | tr '\n' ' ')"
      docker compose up -d "${keep[@]}"
    fi ;;
  *) docker compose up -d ;;
esac
remove_old_mornye

# ─────────────────────────────────────────────────────────────────
#  等待 Soulcold + 验证每个后端
# ─────────────────────────────────────────────────────────────────
echo
echo -n "等待Soulcold上线 "
for i in $(seq 1 60); do
  #  任何答案都意味着 Soulcold 已启动：/rest/ping 在 Soulcold 自己的端口上应答，即使仪表板也如此
  #  有自己的港口。
  ping_code=$(curl -s -m 2 -o /dev/null -w '%{http_code}' "http://localhost:${OCTO_PORT}/rest/ping" 2>/dev/null || true)
  if [ -n "$ping_code" ] && [ "$ping_code" != 000 ]; then
    echo
    green "✓ Soulcold 回复 http://localhost:${OCTO_PORT}"
    break
  fi
  echo -n "."
  sleep 2
  if [ "$i" = "60" ]; then
    echo
    red "Soulcold在2分钟内没有回复。"
    echo "  检查：docker compose logs octo"
    echo "  重启： docker compose down && docker compose up -d"
    exit 1
  fi
done

if [ "$SPLIT" = true ]; then
  #  状态路由仅在仪表板自己的端口上应答，该端口可能会侦听
  #  另一个地址，因此每个服务的状态都留给仪表板。
  echo
  dim "  仪表板有自己的端口 ($ADMIN_PORT)：在其状态页面上查看每个服务。"
else
  echo
  bold "──── 服务健康──────────────────────────────────────────"
  #  Soulcold 在启动后几秒钟内回答，在 Navidrome、slskd 或 shim 可能启动之前，所以
  #  这些最多一分钟（Soulcold 的答案每 10 秒更新一次）。 octo-sonic 不等人
  #  for：它表示只要音乐文件夹为空，它就看不到该文件夹，就像在
  #  新鲜的入门堆栈。
  waited=false
  for _ in $(seq 1 12); do
    status_json=$(curl -sS -m 5 "http://localhost:${OCTO_PORT}/api/admin/status" 2>/dev/null || echo "{}")
    grep -Eq '"(navidrome|slskd|ytDlpShim)":\{"ok":false' <<< "$status_json" || break
    [ "$waited" = true ] || echo -n "  等待其他服务启动 "
    waited=true
    echo -n "."
    sleep 5
  done
  if [ "$waited" = true ]; then echo; fi
  check_svc() {
    local name="$1" key="$2"
    if grep -Eq "\"$key\":\\{[^}]*\"configured\":false" <<< "$status_json"; then
      printf "  %-14s " "$name"; dim "- 关闭（可选）"
    elif grep -q "\"$key\":{\"ok\":true" <<< "$status_json"; then
      printf "  %-14s " "$name"; green "✓ 好的"
    else
      local detail
      detail=$(sed -n "s/.*\"$key\":{[^}]*\"detail\":\"\\([^\"]*\\)\".*/\\1/p" <<< "$status_json")
      detail="${detail%%$'\n'*}"
      detail="${detail:0:100}"
      printf "  %-14s " "$name"; yellow "⚠ ${detail:-无法访问，原因请看仪表盘}"
    fi
  }
  check_svc "Navidrome"  "navidrome"
  check_svc "Last.fm"    "lastfm"
  check_svc "yt-dlp shim" "ytDlpShim"
  check_svc "octo-sonic" "sonic"
  check_svc "slskd"      "slskd"
  if [ "${DOWNLOAD_SOURCE,,}" = "lidarr" ]; then
    check_svc "Lidarr" "lidarr"
  fi
fi

# ─────────────────────────────────────────────────────────────────
#  更新助手（可选）
# ─────────────────────────────────────────────────────────────────
#  让仪表板的「关于」页面一键安装新版本。 Linux
#  仅使用 systemd；在其他地方，仪表板显示要运行的命令。
if [ -d /run/systemd/system ]; then
  echo
  bold "──── 更新────────────────────────────────────────────────"
  echo "  Soulcold 可以通过一个小程序从其仪表板安装新版本"
  echo "  本机上的服务（脚本/更新程序）。 Soulcold 本身永远不会得到"
  echo "  访问 Docker；它只能请求最新版本。"
  if ask_yn "  让仪表板更新Soulcold？" "y"; then
    scripts/updater/install-updater.sh || yellow "  ⚠ 未安装更新助手；仪表板将显示该命令。"
  fi
fi

# ─────────────────────────────────────────────────────────────────
# Done
# ─────────────────────────────────────────────────────────────────
echo
bold "═══════════════════════════════════════════════════════════"
green "  完毕。接下来要做三件事："
echo
if [ "$SERVER_MODE" = "Octo" ]; then
  echo "  1. 打开仪表板创建你的所有者帐户并扫描你的曲库："
  bold  "       http://localhost:${DASHBOARD_PORT}/admin"
  echo
  echo "  2. 直接在浏览器中收听或将任何 OpenSubsonic 应用程序指向："
  bold  "       http://<this-host>:${OCTO_PORT}"
  echo "     在管理仪表板的「用户」下管理帐户和 API 密钥。"
else
  if [ "$STARTER" = true ]; then
    echo "  你的音乐服务器是Navidrome，在Soulcold旁边启动。它的管理员登录，"
    echo "对于仪表板和你的音乐应用程序："
    bold  "       管理员 / $NAVIDROME_ADMIN_PASSWORD"
    echo "     （也在 .env 中作为 NAVIDROME_ADMIN_PASSWORD）"
    echo
  fi
  echo "  1. 打开仪表板以查看设置（使用 Navidrome 管理员登录）："
  bold  "       http://localhost:${DASHBOARD_PORT}/admin"
  echo
  echo "  2. 将你的音乐应用程序（Soulcold 自己的、Feishin、Arpeggi、Narjo 等）指向："
  bold  "       http://<this-host>:${OCTO_PORT}"
  if [ "$STARTER" = true ]; then
    echo "     添加在Navidrome自己的页面中收听的人：http://<this-host>:4533"
  else
    echo "     使用你的 Navidrome 登录名登录； Soulcold 通过它。"
  fi
fi
echo
echo "  3. 测试一下：搜索一位你不完全拥有的艺术家。拥有的曲目来了"
echo "     先起来； Last.fm 的建议填补了其余部分。点按一个即可听到"
first_source="Soulseek"
[ "$SLSKD_ENABLED" = true ] || first_source="Mornye"
if dashboard_has HeartDownloadSources; then
  echo "     它。心之所至，从心之源下载优先。"
else
  case "$DOWNLOAD_SOURCE" in
    Lidarr) echo "     它。心动吧，将完整专辑发送给 Lidarr。" ;;
    YouTube) echo "     它。心动的话就从YouTube下载吧。" ;;
    SoulseekThenYouTube) echo "     它。心动的话可以通过$first_source下载，或者当$first_source什么都没有的时候通过YouTube下载。" ;;
    *) echo "     它。心动的话可以通过$first_source下载。" ;;
  esac
fi
echo
if [ "$SLSKD_ENABLED" = true ]; then
  dim "  slskd Web UI：http://<this-host>:5030（.env 中的 SLSKD_USERNAME 和 SLSKD_PASSWORD；或在仪表板上打开 slskd）"
  dim "  共享：转发TCP 50300到本机；仪表板的 Soulseek 页面对其进行测试"
fi
if [ "$MORNYE_ON" = true ]; then
  dim "  Mornye: http://<this-host>:$(existing SPOTIFLAC_PORT 8010) （使用 ?token= 和 .env 中的 SPOTIFLAC_WEB_TOKEN 打开它）"
  dashboard_has Spotiflac && dim "  使用 Mornye 进行的下载在仪表板的 Mornye 页面上进行管理；在那里打开或关闭它。"
fi
if [ "$STARTER" = true ]; then
  dim "  Navidrome: http://<this-host>:4533（添加人员、更改密码；音乐应用程序使用 ${OCTO_PORT}）"
fi
dim "  停止：docker compose down"
dim "  稍后更新：管理仪表板、关于（或参阅自述文件中的更新）"
bold "═══════════════════════════════════════════════════════════"
