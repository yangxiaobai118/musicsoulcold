# Soulcold（霜魂）1.1.0

个人自用的音乐搜索、播放与下载服务，基于 [Octo](https://github.com/winters27/octo) 改造。
界面和配置说明已汉化，保留上游的内部标识（`octo` 可执行文件、服务名、环境变量名）以保持兼容。

- 搜：曲库内搜索，以及 YouTube / Deezer 等外部搜索。
- 播：浏览器播放器、Subsonic / OpenSubsonic 客户端、YouTube 流式播放。
- 下：红心歌曲自动下载入库；填写 Soulseek 账号后默认 Soulseek 优先、YouTube 兜底；“查找歌曲”对曲库外歌曲也支持 YouTube 直接下载；也可以接 Lidarr。
- 原生安装：直接运行在 Linux + systemd 下，自动安装 yt-dlp shim 和 slskd，**不需要 Docker**。

> 本仓库是个人改造版。上游英文说明保留在 [docs/upstream-README.en.txt](docs/upstream-README.en.txt)，其中关于 Docker、云端部署等内容不适用于本改造版。
>
> 根目录的 `install.sh` 是原生 Linux 一键安装脚本；旧版 Docker Compose 安装器保留在 `install-docker.sh`，不推荐使用。

## 一键安装（原生 Linux）

在 Linux 上执行：

```bash
bash <(curl -Ls https://raw.githubusercontent.com/yangxiaobai118/musicsoulcold/main/install.sh)
```

脚本会自动识别 amd64/arm64，下载最新 Release 的完整安装包，校验 SHA256，然后在需要时调用 `sudo` 安装。安装 Octo、yt-dlp shim 和 slskd；终端会询问 Soulseek 账号（可留空）。无需 Docker。

## 当前改造内容

- 产品名改为 **Soulcold / 霜魂**，版本号 **1.1.0**。
- 前端管理台、播放器、家庭页面的主要界面汉化；家庭页默认中文。
- 中文语言包接入：前端与 Rust 服务端均增加 `zh` 语言。
- 安装脚本、原生 Linux 安装脚本、systemd 单元、环境变量示例、本 README 汉化。
- 默认面向原生 Linux 安装，并关闭了会覆盖改动的上游更新检查。
- 默认 `Server__Mode=Octo`（自带音乐服务）；安装 slskd 后，填写 Soulseek 账号时 `Subsonic__DownloadSource=SoulseekThenYouTube`，不填写时保持 `YouTube`。
- 安装器自动安装 slskd 0.26.2（官方自包含 Linux 包，不需要额外 .NET 运行时），生成 slskd 配置和随机 API 密码，安装 `slskd.service`，并把 `/srv/music` 作为下载目录。
- “查找歌曲”原先只认 Soulseek/Lidarr；现在对曲库外歌曲会列出 YouTube 来源，选择后直接下载。曲库内歌曲的“更好音质”替换仍只使用 Soulseek/Lidarr，避免 YouTube 有损音频覆盖曲库文件。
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

仓库自带 `.github/workflows/soulcold-linux.yml`。推送到 `main`、手动运行该工作流，或推送 `v*` 标签时，会在 Linux 上编译并生成：

- `soulcold-1.1.0-linux-amd64-install.tar.gz`：推荐下载的完整安装包，内含 Soulcold 主程序包、yt-dlp shim、安装脚本、配置示例和校验文件。
- `octo-1.1.0-linux-amd64.tar.gz`：主程序包（安装脚本也接受它和单独的 shim 包）。
- `octo-yt-dlp-shim-2026.12.18.tar.gz`：yt-dlp shim 包。

也可以手动运行 GitHub Actions 的工作流，在 `arch` 中选择 `amd64` 或 `arm64`。工作流在标签 `v1.1.0` 上会自动创建 Release。

下载完整安装包后，解压、校验并安装：

```bash
tar -xzf soulcold-1.1.0-linux-amd64-install.tar.gz
cd soulcold-1.1.0-linux-amd64-install
sha256sum -c SHA256SUMS
sudo ./install-soulcold.sh \
  octo-1.1.0-linux-amd64.tar.gz \
  octo-yt-dlp-shim-2026.12.18.tar.gz
```

安装脚本会在目标机器上检查并安装依赖、创建 `octo` 用户和 systemd 服务，并自动下载安装 slskd；不需要 Docker。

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
dist/octo-1.1.0-linux-amd64.tar.gz
dist/SHA256SUMS
```

ARM64 机器请在 ARM64 构建机上执行，脚本会自动把包名改为 `arm64`。

再下载同版本的 yt-dlp shim：

```bash
curl -fL -O https://github.com/winters27/octo/releases/download/<上游标签>/octo-yt-dlp-shim-<上游标签>.tar.gz
```

## 在 Linux 上安装

把以下文件拷到目标服务器（或直接在目标服务器上执行构建）：

- `dist/octo-1.1.0-linux-amd64.tar.gz`
- `octo-yt-dlp-shim-<上游标签>.tar.gz`
- `deploy/native/install-soulcold.sh`

然后以 root 执行：

```bash
chmod +x install-soulcold.sh
sudo ./install-soulcold.sh \
  dist/octo-1.1.0-linux-amd64.tar.gz \
  octo-yt-dlp-shim-<上游标签>.tar.gz
```

安装脚本会：

1. 安装系统依赖（按发行版使用 apt/dnf/yum）。
2. 创建 `octo` 系统用户。
3. 把主程序解包到 `/opt/octo`，shim 解包到 `/opt/octo-yt-dlp-shim`。
4. 创建 shim 的 Python 虚拟环境，安装 `requirements.txt`，下载 yt-dlp 与 deno。
5. 自动下载 slskd 0.26.2，解包到 `/opt/slskd`，生成 `/var/lib/slskd/slskd.yml` 和 `slskd.service`。
6. 写入/更新 `/etc/octo/octo.env` 与现有 `settings.json`：接好 slskd 地址、随机 API 密码和 Soulseek 下载来源。
7. 安装/更新并重启 `octo.service`、`octo-yt-dlp-shim.service`、`slskd.service`。

安装过程中会询问 Soulseek 网络账号和是否分享曲库（都可以留空/按默认，之后也能补）。不填 Soulseek 账号时 slskd 会安装但不启用，红心下载继续走 YouTube。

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
# 填写了 Soulseek 账号时为 SoulseekThenYouTube；否则为 YouTube
Subsonic__DownloadSource=SoulseekThenYouTube
Library__DownloadPath=/srv/music
YouTube__ShimUrl=http://127.0.0.1:8080
# slskd（Soulseek）
Soulseek__Enabled=true
Soulseek__BaseUrl=http://127.0.0.1:5030
Soulseek__Username=slskd
Soulseek__Password=<安装器生成的密码>
Soulseek__SharedFolders=[Music]/srv/music
Soulseek__ShareLibrary=false
# 原生安装没有 octo-sonic
RadioSources__SoundsAlike=false
# 不要向上游 Octo 的发布仓库检查更新，避免覆盖 Soulcold 的改动
Updates__Check=false
```

不填 Soulseek 账号时，安装器写 `Soulseek__Enabled=false` 和 `Subsonic__DownloadSource=YouTube`；slskd 仍然安装，之后在管理台补上账号即可。

修改后重启：

```bash
sudo systemctl restart octo octo-yt-dlp-shim slskd
```

### 关于“搜→播→下”

默认安装会自动准备三套服务：Octo、yt-dlp shim 和 slskd。

- 搜索：曲库内搜索 + YouTube / Deezer 等外部搜索。
- 播放：浏览器播放器通过 yt-dlp shim 获取 YouTube 音频流；曲库歌曲直接从 `/srv/music` 读取。
- 下载：红心歌曲在填写 Soulseek 账号后默认 **Soulseek 优先，YouTube 兜底**（`SoulseekThenYouTube`）；没有填写 Soulseek 账号时使用 YouTube。
- 查找歌曲：曲库外歌曲可以选 YouTube 直接下载；曲库内“更好音质”替换仍只使用 Soulseek/Lidarr。

### Soulseek 账号与 slskd

安装时会询问你的 **Soulseek 网络账号**（不是 slskd 网页登录）。填写后，安装器会：

1. 按官方自包含包安装 slskd 0.26.2 到 `/opt/slskd`。
2. 生成 `/var/lib/slskd/slskd.yml`，下载目录设为 `/srv/music`，并开启远程配置（Octo 的“分享我的曲库”开关需要它）。
3. 生成随机 slskd API 密码，写入 `/etc/octo/octo.env` 的 `Soulseek__Password`，并设置 `Soulseek__Username=slskd`。
4. 在已存在的 `/var/lib/octo/settings.json` 中同步连接信息；如果以前保存过“下载来源”，把 Soulseek 打开并放到第一位，其他来源顺序不变。
5. 没有保存过自定义来源时，将 `Subsonic__DownloadSource` 设为 `SoulseekThenYouTube`。

如果安装时跳过了 Soulseek 账号，或以后要更换账号：

1. 打开 slskd 自己的页面：`http://<服务器地址>:5030`。
2. 用用户名 `slskd` 和 `/etc/octo/octo.env` 中的 `Soulseek__Password` 登录。这个密码是 slskd 的网页/API 密码；不要和 Soulseek 账号密码混淆。
3. 在 slskd 的 Settings 里填写 Soulseek 用户名和密码并保存，然后重启 slskd：
   ```bash
   sudo systemctl restart slskd
   ```
4. 在 Octo 管理台 **Soulseek → 连接方式** 打开“使用Soulseek”；在 **播放源与红心 → 下载来源** 打开 Soulseek。

也可以不交互安装，提前把账号放进环境变量：

```bash
SLSKD_SOULSEEK_USERNAME='你的 Soulseek 用户名' \
SLSKD_SOULSEEK_PASSWORD='你的 Soulseek 密码' \
  bash <(curl -Ls https://raw.githubusercontent.com/yangxiaobai118/musicsoulcold/main/install.sh)
```

需要 Last.fm 电台/推荐时，在管理台“Last.fm”页面填入自己的 API key（可选，不填也能用 YouTube Music / ListenBrainz 和其他内置电台）。

### 在 Soulseek 上分享

Soulseek 依赖分享：很多人不会给不分享任何内容的人发送文件，所以不共享时下载更容易失败。

- 安装器会询问是否把 `/srv/music` 分享给 Soulseek；选是后 Octo 在管理台 **Soulseek** 页面的“在 Soulseek 上分享我的曲库”开关就是打开的。
- 也可以之后在管理台 Soulseek 页面切换；Octo 会通过 slskd 的 API 写入分享列表。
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
- 备份：停止服务后备份上述目录和文件即可。建议包含 `/var/lib/slskd`。

## 更新

因为是个人改造版，默认不检查上游更新（`Updates__Check=false`），也不建议直接使用上游的自动更新器。

更新步骤：

1. 拉取新源码，重新执行 `deploy/native/build-soulcold.sh`。
2. 用新的 `octo-1.1.0-linux-<arch>.tar.gz` 再跑一次 `install-soulcold.sh`；脚本会把旧的 `/opt/octo` 和 `/opt/slskd` 改名为 `.previous.<时间>`，更新 slskd 和配置，并重启三个服务。
3. 观察日志和服务状态，确认搜索、播放、下载正常后再删除旧备份。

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
