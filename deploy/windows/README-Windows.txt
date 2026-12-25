Soulcold（霜魂）Windows 绿色免安装版
=====================================

解压即用：不用安装，不写注册表，整个文件夹可以随意移动或删掉。

一、启动
1. 双击 start.cmd。第一次运行会生成 config\octo.env、config\settings.json 和 music\ 目录。
2. 浏览器 3 秒后自动打开管理台 http://127.0.0.1:5274/admin ，按页面提示创建管理员账号。
   播放器：http://127.0.0.1:5274/player/
3. 关闭黑色窗口即停止 Soulcold，也可以双击 stop.cmd 结束进程。

二、把歌放进曲库
把音乐文件（mp3 / flac / m4a / ogg …）拷到 music\ 目录，
回到管理台扫描曲库即可。想换目录就在 config\octo.env 里取消 Library__DownloadPath 的注释后修改。

三、配置与数据
config\octo.env      —— 所有设置，写法和 Linux 版一致（Section__Key=value），# 开头是注释。
config\settings.json —— 管理台保存的设置，首次启动自动生成。
native-install.txt   —— Octo 识别“原生安装（不是 Docker）”的标记，和上游原生包一样，别删。
账号库、曲库数据库等数据也都在 config\ 里；备份只要复制 config\ 和 music\ 两个文件夹。
端口默认 5274。只想本机可访问，就把 config\octo.env 里加上：
  ASPNETCORE_URLS=http://127.0.0.1:5274
（Windows 防火墙可能会拦一次，允许“专用网络”即可。）

四、可选组件（放进 tools\ 目录就行，start.cmd 会把 tools\ 加进 PATH）
- ffmpeg.exe、ffprobe.exe：转码、生成预览、读取时长。https://www.gyan.dev/ffmpeg/builds/
- fpcalc.exe：AcoustID 指纹（管理台“下载校验”）。https://acoustid.org/chromaprint
- slskd（Soulseek）：官方提供 slskd-*-win-x64.zip。解压后运行 slskd.exe，
  到 http://127.0.0.1:5030 登录网页并填 Soulseek 账号；
  然后在 config\octo.env 里把 Soulseek__Enabled 改成 true，
  并填 Soulseek__BaseUrl=http://127.0.0.1:5030、Soulseek__Username、Soulseek__Password（slskd 网页的登录）。
- YouTube：Linux 版由 yt-dlp shim 提供（Python + yt-dlp），Windows 包暂未内置，
  所以 config\octo.env 里 YouTube__ShimUrl 默认是注释状态。

五、常见问题
- 端口被占用：在 config\octo.env 里加 ASPNETCORE_URLS=http://0.0.0.0:5280。
- 这个包就是服务端：手机、平板、其他电脑的浏览器都能访问 http://<这台电脑的 IP>:5274/ ，
  也可以在它们上面装 Subsonic / OpenSubsonic 客户端（如 Octo 客户端）。
- 卸载：删掉整个文件夹即可。
