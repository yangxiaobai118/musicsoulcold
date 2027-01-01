# Soulcold（霜魂）1.1.4

个人自用的音乐搜索、播放与下载服务，基于 [Octo](https://github.com/winters27/octo) 改造。
界面和配置说明已汉化，保留上游的内部标识（`octo` 可执行文件、服务名、环境变量名）以保持兼容。

- 搜：曲库内搜索，以及 YouTube / Deezer 等外部搜索。
- 播：浏览器播放器、Subsonic / OpenSubsonic 客户端、YouTube 流式播放。
- 下：slskd 自动接入为附加下载源；喜欢的歌曲默认 Soulseek 优先，失败或没有副本时回退 YouTube；“查找歌曲”对曲库外歌曲也支持 YouTube 直接下载；也可以接 Lidarr。
- 原生安装：直接运行在 Linux + systemd 下，自动安装 yt-dlp shim 和 slskd，**不需要 Docker**。

> 本仓库是个人改造版。上游英文说明保留在 [docs/upstream-README.en.txt](docs/upstream-README.en.txt)，其中关于 Docker、云端部署等内容不适用于本改造版。
>
> 根目录的 `install.sh` 是原生 Linux 一键安装脚本；旧版 Docker Compose 安装器保留在 `install-docker.sh`，不推荐使用。

## 一键安装（原生 Linux）

在 Linux 上执行：

```bash
bash <(curl -Ls https://raw.githubusercontent.com/yangxiaobai118/musicsoulcold/main/install.sh)
```

脚本会自动识别 amd64/arm64，下载最新 Release 的完整安装包，校验 SHA256，然后在需要时调用 `sudo` 安装。安装 Octo、yt-dlp shim 和 slskd，并自动生成 slskd API 登录配置；安装时会询问一次是否现在填写 Soulseek 账号（输入 y 填写，回车默认跳过）。无需 Docker。

## 当前改造内容

- 产品名改为 **Soulcold / 霜魂**，版本号 **1.1.4**。
- 前端管理台、播放器、家庭页面的主要界面汉化；家庭页默认中文。
- 中文界面里的喜欢相关文案已统一；安装结束时直接输出本机 IPv4 对应的管理台、播放器和 slskd 地址。
- 中文语言包接入：前端与 Rust 服务端均增加 `zh` 语言。
- 安装脚本、原生 Linux 安装脚本、systemd 单元、环境变量示例、本 README 汉化。
- 默认面向原生 Linux 安装。更新检查读取 Soulcold 自己的 GitHub Release（`vX.Y.Z`），不再查询上游 Octo；自动检查默认关闭（`Updates__Check=false`），可在“关于 & 更新”手动检查。
- 默认 `Server__Mode=Octo`（自带音乐服务）；始终把 slskd 作为附加下载源：`Subsonic__DownloadSource=SoulseekThenYouTube`，Soulseek 失败或未登录时回退 YouTube。
- 安装器自动安装 slskd 0.26.2（官方自包含 Linux 包，不需要额外 .NET 运行时），生成 slskd 配置和随机 API 密码，安装 `slskd.service`，并自动写入 Octo 的 slskd API 连接、下载来源和 `OutageHoldHours=0`（失败不等维护窗口，直接回退 YouTube）。安装时可选择是否现在填写 Soulseek 网络账号（y 输入，回车默认跳过）。
- 内置 AcoustID 应用程序密钥：构建时经 `OCTO_ACOUSTID_APPLICATION_KEY` 编译进二进制，安装器同时把同一把写入 `octo.env` 的 `Soulseek__AcoustIdApiKey`。管理台“下载校验”页因此可以直接“连接 AcoustID”账号，不需要自己注册应用。
- 安装结束会直接显示 slskd 网页的登录用户名与密码；安装器确保 `/srv/music` 对 `octo` 可写，并在生成的 `slskd.yml` 写入 `soulseek.connection.mtu: 1500`（避免 MTU 9000 巨型帧主机登录后反复掉线）。
- 界面文案补齐：状态页设置清单（标题、说明、按钮、汇总）与 slskd 未登录提示均按原生安装改写；导入歌单识别中文表头（歌曲名、歌手、专辑、时长、歌单、添加时间）。
- 管理台与网页播放器的中文继续查漏补缺，术语对齐客户端术语表（歌单、账号、播放队列、滚动歌词等）；服务端推送通知（ntfy / Discord）改为中文输出；补充 `docs/env.example.zh-CN` 中文精简配置模板。
- 品牌图标更换为 Snowflake S：站点 favicon / 侧栏 logo / PWA 图标 / 登录页标记 / 分享图 / 文档横幅。
- “查找歌曲”原先只认 Soulseek/Lidarr；现在对曲库外歌曲会列出 YouTube 来源，选择后直接下载。曲库内歌曲的“更好音质”替换仍只使用 Soulseek/Lidarr，避免 YouTube 有损音频覆盖曲库文件。
- 新增 Windows 绿色免安装包：`.github/workflows/soulcold-windows.yml` 在 Windows 上编译 x64 版，打包成 `soulcold-<版本>-windows-x64-portable.zip`（`octo.exe` + `wwwroot` + `Assets` + `data` + 配置示例 + `start.cmd`/`stop.cmd`），解压双击 `start.cmd` 即用，界面同样是汉化后的版本。
- 已核对上游 Octo：最新 Release 仍为 `2026.12.18`，没有更新的提交；本次没有需要合并的上游更新。
- 保留上游的 `octo` 内部名称，因此升级时不会破坏既有数据目录、服务名和配置项。

## 系统要求

推荐 Debian 12 / Ubuntu 22.04 及以上 / Fedora 36 及以上。

- glibc ≥ 2.35（RHEL 9 的 glibc 2.34 不能直接运行原生二进制）
- `ca-certificates`、`ffmpeg`、`fpcalc`（`libchromaprint-tools`）、`libicu`（slskd 的 .NET 运行时需要）、中文字体
- `python3-venv`、`curl`、`unzip`
- yt-dlp shim 还需要 yt-dlp 和 deno（安装脚本会自动下载）
- slskd 使用官方自包含二进制（安装脚本自动下载 0.26.2，不需要 .NET 运行时）；Soulseek 账号需要自行在 [slsknet.org](https://www.slsknet.org) 注册
- 构建需要 Rust 1.99（`rust-toolchain.toml` 会指定版本）

## 预构建安装包（GitHub Actions）

仓库自带 `.github/workflows/soulcold-linux.yml`。推送到 `main` 默认构建 amd64，推送 `v*` 标签会同时构建 amd64 和 arm64 并自动创建 Release。

生成的包：

- `soulcold-1.1.4-linux-amd64-install.tar.gz`：推荐下载的完整安装包，内含 Soulcold 主程序包、yt-dlp shim、安装脚本、配置示例和校验文件。
- `soulcold-1.1.4-linux-arm64-install.tar.gz`：arm64 完整安装包。
- `octo-1.1.4-linux-amd64.tar.gz` / `octo-1.1.4-linux-arm64.tar.gz`：对应架构的主程序包（安装脚本也接受它和单独的 shim 包）。
- `octo-yt-dlp-shim-2026.12.18.tar.gz`：yt-dlp shim 包。

也可以手动运行 GitHub Actions 的工作流，在 `arch` 中选择 `amd64`、`arm64` 或 `both`。推送到 `v*` 标签时会自动同时构建两种架构并创建 Release，不再需要手动补跑 arm64。

下载完整安装包后，解压、校验并安装：

```bash
tar -xzf soulcold-1.1.4-linux-amd64-install.tar.gz
cd soulcold-1.1.4-linux-amd64-install
sha256sum -c SHA256SUMS
sudo ./install-soulcold.sh \
  octo-1.1.4-linux-amd64.tar.gz \
  octo-yt-dlp-shim-2026.12.18.tar.gz
```

安装脚本会在目标机器上检查并安装依赖、创建 `octo` 用户和 systemd 服务，并自动下载安装 slskd；不需要 Docker。

## Windows 绿色免安装包

仓库还带有 `.github/workflows/soulcold-windows.yml`，在 `windows-latest` 上编译 x64 版并打成解压即用的绿色包；推送 `v*` 标签时会和 Linux 包一起挂到同一个 Release。

- `octo-1.1.4-windows-amd64.zip`：和上游 octo 的 release 包一样的纯编译结果，`octo.exe` + `wwwroot/` + `Assets/` + `data/` + `licenses/` + `LICENSE` + `native-install.txt`，不带启动脚本。
- `soulcold-1.1.4-windows-x64-portable.zip`：Windows 64 位绿色免安装包，内含 `octo.exe`、`wwwroot/`、`Assets/`、`data/`、`native-install.txt`（同上游原生包，告诉 Octo 它不是跑在 Docker 里）、`config/octo.env.example`、`start.cmd` / `start.ps1`、`stop.cmd` / `stop.ps1`、`README-Windows.txt`。

用法：解压后双击 `start.cmd`，3 秒后浏览器会自动打开 `http://127.0.0.1:5274/admin`；音乐放进包里的 `music\` 目录。配置在 `config\octo.env`（写法同 Linux 的 `Section__Key=value`），账号库和曲库数据也都存在 `config\` 里。把 `ffmpeg.exe`、`ffprobe.exe`、`fpcalc.exe` 放进 `tools\` 目录即可被识别。Soulseek（slskd）和 YouTube（yt-dlp shim）在 Windows 上不是内置的，详见包内的 `README-Windows.txt`。

## 从源码构建原生包

在一台 Linux 构建机上执行：

```bash
# 1. 安装 Rust 1.99（还没有安装时）
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --default-toolchain 1.99
source "$HOME/.cargo/env"

# 2. 取源码
git clone <你的 Soulcold 仓库地址> soulcold
cd soulcold

# 3. 下载一份上游原生发布包，只取其中的 data/（地名数据 + Music Graph）
#    版本号换成上游发布页里的任意 Linux amd64 版本
curl -fL -O https://github.com/winters27/octo/releases/download/<上游标签>/octo-<上游标签>-linux-amd64.tar.gz

# 4. 编译并打包
./deploy/native/build-soulcold.sh octo-<上游标签>-linux-amd64.tar.gz
```

成功后会生成：

```text
dist/octo-1.1.4-linux-amd64.tar.gz
dist/SHA256SUMS
```

ARM64 机器请在 ARM64 构建机上执行，脚本会自动把包名改为 `arm64`。

再下载同版本的 yt-dlp shim：

```bash
curl -fL -O https://github.com/winters27/octo/releases/download/<上游标签>/octo-yt-dlp-shim-<上游标签>.tar.gz
```

## 在 Linux 上安装

把以下文件拷到目标服务器（或直接在目标服务器上执行构建）：

- `dist/octo-1.1.4-linux-amd64.tar.gz`
- `octo-yt-dlp-shim-<上游标签>.tar.gz`
- `deploy/native/install-soulcold.sh`

然后以 root 执行：

```bash
chmod +x install-soulcold.sh
sudo ./install-soulcold.sh \
  dist/octo-1.1.4-linux-amd64.tar.gz \
  octo-yt-dlp-shim-<上游标签>.tar.gz
```

安装脚本会：

1. 安装系统依赖（按发行版使用 apt/dnf/yum）。
2. 创建 `octo` 系统用户。
3. 把主程序解包到 `/opt/octo`，shim 解包到 `/opt/octo-yt-dlp-shim`。
4. 创建 shim 的 Python 虚拟环境，安装 `requirements.txt`，下载 yt-dlp 与 deno。
5. 自动下载 slskd 0.26.2，解包到 `/opt/slskd`，生成 `/var/lib/slskd/slskd.yml` 和 `slskd.service`。
6. 自动写入/更新 `/etc/octo/octo.env` 与现有 `settings.json`：生成 slskd 网页/API 密码，接好 slskd API，设置 Soulseek 优先、YouTube 回退。
7. 安装/更新并重启 `octo.service`、`octo-yt-dlp-shim.service`、`slskd.service`。

安装时会询问一次是否现在填写 Soulseek 网络账号：输入 y 后填用户名和密码，输入 n 或直接回车则跳过（默认跳过，非交互环境不询问）。Octo 与 slskd 的 API 连接自动配好；slskd 的 Soulseek 网络账号可以之后在 slskd 页面填写，或安装前通过环境变量传入。没有填写时，喜欢的歌曲会先尝试 Soulseek，拿不到就立刻回退 YouTube。

安装结束时会自动探测本机 IPv4，直接打印管理台、播放器和 slskd 的实际地址（并直接显示 slskd 网页的登录用户名与密码），不再显示 `<服务器地址>` 占位符。

默认路径：

| 路径 | 用途 |
| --- | --- |
| `/opt/octo` | 主程序、`wwwroot/`、`Assets/`、`data/` |
| `/opt/octo-yt-dlp-shim` | yt-dlp shim 及虚拟环境 |
| `/opt/slskd` | slskd（Soulseek 客户端） |
| `/var/lib/slskd` | slskd 配置、日志与状态（`slskd.yml`） |
| `/etc/octo/octo.env` | 本机配置 |
| `/var/lib/octo` | `settings.json` 和运行状态 |
| `/srv/music` | 音乐目录，也是下载目录 |

安装完成后打开：

```text
管理台：http://<服务器地址>:5274/admin
播放器：http://<服务器地址>:5274/player/
```

第一次打开管理台会要求创建管理员帐号。创建后到“用户”页面添加其他听众。

## 默认配置

安装器生成的 `/etc/octo/octo.env` 关键项如下。`Soulseek__Password` 是安装器随机生成的 slskd 网页/API 登录密码，**不是** Soulseek 网络账号的密码：

```ini
# 使用 Soulcold 自带音乐服务（不依赖 Navidrome）
Server__Mode=Octo
# Soulseek 先试，失败或没有副本时回退 YouTube
Subsonic__DownloadSource=SoulseekThenYouTube
Library__DownloadPath=/srv/music
YouTube__ShimUrl=http://127.0.0.1:8080
# slskd（Soulseek）
Soulseek__Enabled=true
Soulseek__BaseUrl=http://127.0.0.1:5030
Soulseek__Username=slskd
Soulseek__Password=<安装器生成的密码>
# 不等待 Soulseek 维护/未登录，失败立刻回退 YouTube
Soulseek__OutageHoldHours=0
Soulseek__SharedFolders=[Music]/srv/music
Soulseek__ShareLibrary=false
# 原生安装没有 octo-sonic
RadioSources__SoundsAlike=false
# 更新检查读取 Soulcold 自己的 Release；自动检查默认关闭，可在管理台手动检查
Updates__Repo=yangxiaobai118/musicsoulcold
Updates__Check=false
```

不填 Soulseek 账号时，安装器仍然写 `Soulseek__Enabled=true`、自动配好 slskd API 和 `SoulseekThenYouTube`；slskd 只是还没登录 Soulseek。此时下载会先试 Soulseek、失败立刻回退 YouTube；在 slskd 页面补上账号后，Soulseek 下载自动开始工作。

修改后重启：

```bash
sudo systemctl restart octo octo-yt-dlp-shim slskd
```

### 关于“搜→播→下”

默认安装会自动准备三套服务：Octo、yt-dlp shim 和 slskd。

- 搜索：曲库内搜索 + YouTube / Deezer 等外部搜索。
- 播放：浏览器播放器通过 yt-dlp shim 获取 YouTube 音频流；曲库歌曲直接从 `/srv/music` 读取。
- 下载：slskd 始终作为附加下载源。喜欢的歌曲默认 **Soulseek 优先，失败、未登录或没有副本时立刻回退 YouTube**（`SoulseekThenYouTube`，`OutageHoldHours=0`）。
- 查找歌曲：曲库外歌曲可以选 YouTube 直接下载；曲库内“更好音质”替换仍只使用 Soulseek/Lidarr。

### Soulseek 账号与 slskd API

安装器不会询问 Soulseek 网络账号。它会自动：

1. 按官方自包含包安装 slskd 0.26.2 到 `/opt/slskd`。
2. 生成 `/var/lib/slskd/slskd.yml`，下载目录设为 `/srv/music`，并开启远程配置（Octo 的“分享我的曲库”开关需要它）。
3. 生成随机 slskd 网页/API 密码，写入 `/etc/octo/octo.env` 的 `Soulseek__Password`，并设置 `Soulseek__Username=slskd`。
4. 设置 `Soulseek__BaseUrl=http://127.0.0.1:5030`、`Soulseek__Enabled=true` 和 `Soulseek__OutageHoldHours=0`。
5. 在已存在的 `/var/lib/octo/settings.json` 中同步连接信息；把“下载来源”设为 Soulseek 第一、YouTube 第二并打开两者，失败时直接回退 YouTube。
6. 没有保存过自定义来源时，`Subsonic__DownloadSource` 设为 `SoulseekThenYouTube`。

Soulseek 网络账号只保存在 slskd 自己的配置里，Octo 只通过 slskd API 连接，不接触你的 Soulseek 密码。安装时不需要填；之后按下面步骤补充：

1. 打开 slskd 自己的页面：`http://<服务器地址>:5030`。
2. 用用户名 `slskd` 和 `/etc/octo/octo.env` 中的 `Soulseek__Password` 登录。这个密码是 slskd 的网页/API 密码；不要和 Soulseek 账号密码混淆。
3. 在 slskd 的 Settings 里填写 Soulseek 用户名和密码并保存，需要时重启 slskd：
   ```bash
   sudo systemctl restart slskd
   ```
4. 在 Octo 管理台 **Soulseek → 连接方式** 可以看到 slskd 地址和 API 登录已经自动填好；填好 Soulseek 账号后这里会显示已登录。

如果想在安装时直接写入 Soulseek 账号，可以在运行命令前设置环境变量：

```bash
SLSKD_SOULSEEK_USERNAME='你的 Soulseek 用户名' \
SLSKD_SOULSEEK_PASSWORD='你的 Soulseek 密码' \
  bash <(curl -Ls https://raw.githubusercontent.com/yangxiaobai118/musicsoulcold/main/install.sh)
```

这些变量只用于写 slskd 的 Soulseek 登录；Octo 的 slskd API 登录仍由安装器自动生成。

需要 Last.fm 电台/推荐时，在管理台“Last.fm”页面填入自己的 API key（可选，不填也能用 YouTube Music / ListenBrainz 和其他内置电台）。

### 在 Soulseek 上分享

Soulseek 依赖分享：很多人不会给不分享任何内容的人发送文件，所以不共享时下载更容易失败。

- 安装器默认不开启分享。运行前设置 `SLSKD_SHARE_LIBRARY=true` 可以让安装器打开它；也可以之后在管理台 **Soulseek** 页面的“在 Soulseek 上分享我的曲库”开关切换。Octo 会通过 slskd 的 API 写入分享列表。
- 要接受其他用户的下载，记得在路由器上把 **TCP 50300** 转发到这台机器。**不要转发 5030**（那是 slskd 管理页面）。
- slskd 配置里的 `remote_configuration` 由安装器打开；如果手动改坏，管理台的分享开关会不可用。

## 服务管理

```bash
sudo systemctl status octo octo-yt-dlp-shim slskd
sudo systemctl restart octo octo-yt-dlp-shim slskd
sudo journalctl -u octo -f
sudo journalctl -u octo-yt-dlp-shim -f
sudo journalctl -u slskd -f
```

常用端口：

- `5274`：Soulcold 管理台、播放器、Subsonic API。
- `8080`：仅本机使用的 yt-dlp shim（systemd 默认绑定 `127.0.0.1`）。
- `5030`：slskd 管理页面和 API；Octo 通过 `http://127.0.0.1:5030` 使用它。
- `5031`：slskd 的 HTTPS 页面（自签名证书；不使用可不开放）。
- `50300`：slskd 与其他 Soulseek 用户连接的 TCP 端口；想分享曲库时在路由器转发。

### systemd 单元的内存参数

`deploy/native/octo.service` 已设置以下环境变量，避免大块内存长期不归还系统：

```ini
Environment=GLIBC_TUNABLES=glibc.malloc.mmap_threshold=131072
```

## 配置与备份

- 运行配置：`/var/lib/octo/settings.json`
- 环境配置：`/etc/octo/octo.env`
- slskd 配置：`/var/lib/slskd/slskd.yml`（包含 Soulseek 账号和 slskd 网页/API 登录，权限 600）
- 音乐和下载：`/srv/music`
- 更新检查默认仓库：`yangxiaobai118/musicsoulcold`（`Updates__Repo`，或 `settings.json` 中的 `Updates.Repo`）
- 备份：停止服务后备份上述目录和文件即可。建议包含 `/var/lib/slskd`。

## 更新

更新检查读取 Soulcold 自己的发布仓库 `yangxiaobai118/musicsoulcold`，并用 `vX.Y.Z` 标签与当前 `VERSION` 比较，不再把上游 Octo 的 `2026.x` 日期版本当成新版本。安装器默认关闭自动检查（`Updates__Check=false`），不会在后台联网；在管理台“关于 & 更新”点击“检查更新”即可查看结果。

原生安装无法在页面内直接替换二进制。检测到新版本后，页面会给出以 root 执行的升级命令，下载对应 Release 的完整安装包（`soulcold-<版本>-linux-<架构>-install.tar.gz`），校验包内文件并运行其中的安装脚本。

也可以直接重新执行一键安装，脚本会安装当前最新的 Release：

```bash
bash <(curl -Ls https://raw.githubusercontent.com/yangxiaobai118/musicsoulcold/main/install.sh)
```

升级会保留现有设置和曲库，并把旧的 `/opt/octo`、`/opt/slskd` 改名为 `.previous.<时间>`，然后重启服务。确认搜索、播放、下载正常后，再清理旧备份。

从源码构建升级时：

1. 拉取新源码，重新执行 `deploy/native/build-soulcold.sh`。
2. 用新的 `octo-1.1.4-linux-<arch>.tar.gz` 和对应的 shim 包再跑一次 `install-soulcold.sh`。
3. 观察日志和服务状态，确认正常后再删除旧备份。

## 已知限制

- 没有 `octo-sonic`：`Sounds alike` 相似推荐保持关闭；如需要，可以单独用 Docker 运行上游 sonic 并设置 `RadioSources__SonicUrl`。
- 界面文字、按钮、菜单、设置说明、提示属性（`aria-label`、`title`、`placeholder`）和安装脚本已汉化；剩余英文主要是品牌名、技术路径/命令、第三方服务返回的错误和服务端内部日志。
- 上游前端测试大量断言旧英文文案；汉化后这些断言不会通过，属于文案变更的预期差异。中文语言包、语法和关键结构测试已单独验证。
- 没有 Rust 工具链时无法在本机编译验证；Rust 侧的中文语言包已通过键名/占位符一致性检查，但最终请在 Linux 构建机上跑 `cargo test -p octo-core` 做完整验证。

## 开发与检查

前端不需要构建步骤，`wwwroot/` 直接作为静态文件提供。

可用 Node.js 跑前端测试：

```bash
node --test wwwroot/admin/tests/*.test.mjs
```

中文语言包键名、占位符和复数形式检查：

```bash
node --test \
  wwwroot/admin/tests/i18n_literals.test.mjs \
  wwwroot/admin/tests/i18n_loader.test.mjs \
  wwwroot/admin/tests/i18n_pages.test.mjs \
  wwwroot/admin/tests/i18n_shared_words.test.mjs
```

Rust 检查（需要 Linux + Rust 1.99）：

```bash
cargo test -p octo-core
```

## 许可与致谢

- 本项目基于 [winters27/octo](https://github.com/winters27/octo)，遵循 GPL-3.0-only。
- 原始版权、商标与贡献者信息见 `LICENSE`、`TRADEMARK.md` 和上游文档。
- Soulcold 只是个人使用名；内部 `octo` 名称保留用于兼容。
