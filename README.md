<p align="center"><img src="assets/icons/mac/macplay.iconset/icon_128x128.png" width="104" alt="MacPlay应用图标"></p>

<h1 align="center">MacPlay</h1>

<p align="center">在Mac上显示和操作iPhone的CarPlay界面，支持USB直连与局域网无线连接。</p>

<p align="center">
  <a href="docs/RELEASE-1.3.2.md"><img src="https://img.shields.io/badge/version-1.3.2-2563eb?style=flat-square" alt="版本1.3.2"></a>
  <a href="#使用条件"><img src="https://img.shields.io/badge/platform-macOS%2014%2B-555555?style=flat-square" alt="运行平台"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-GPL--3.0--or--later-2563eb?style=flat-square" alt="项目许可"></a>
</p>

<p align="center">
  <a href="https://github.com/Roylyl/MacPlay/releases"><img src="https://img.shields.io/github/downloads/Roylyl/MacPlay/total?style=flat-square&amp;label=downloads&amp;color=2563eb" alt="发行附件累计下载量"></a>
  <a href="https://github.com/Roylyl/MacPlay/stargazers"><img src="https://img.shields.io/github/stars/Roylyl/MacPlay?style=flat-square&amp;label=stars&amp;color=2563eb" alt="GitHub Star数"></a>
  <a href="https://github.com/Roylyl/MacPlay/forks"><img src="https://img.shields.io/github/forks/Roylyl/MacPlay?style=flat-square&amp;label=forks&amp;color=555555" alt="GitHub Fork数"></a>
  <a href="https://github.com/Roylyl/MacPlay/issues"><img src="https://img.shields.io/github/issues/Roylyl/MacPlay?style=flat-square&amp;label=issues&amp;color=555555" alt="开放Issue数"></a>
  <a href="https://github.com/Roylyl/MacPlay/pulls"><img src="https://img.shields.io/github/issues-pr/Roylyl/MacPlay?style=flat-square&amp;label=pull%20requests&amp;color=555555" alt="开放Pull Request数"></a>
  <a href="https://github.com/Roylyl/MacPlay/commits"><img src="https://img.shields.io/github/last-commit/Roylyl/MacPlay?style=flat-square&amp;label=last%20commit&amp;color=555555" alt="最近提交时间"></a>
</p>

<p align="center"><a href="https://github.com/Roylyl/MacPlay/releases">下载安装包</a> · <a href="#快速入门">快速入门</a> · <a href="#模拟与输入">模拟与输入</a> · <a href="#从源码构建">源码构建</a> · <a href="#更新日志">更新日志</a> · <a href="#捐赠">捐赠</a></p>

## 快速入门

### 使用条件

需要macOS14或更新版本，以及支持CarPlay的iPhone。有线连接需要USB数据线。无线连接需要蓝牙和允许设备互访的局域网。

### 安装

在“苹果菜单→关于本机”中查看芯片，下载对应的DMG，将MacPlay拖入“应用程序”。更新时先退出旧版再替换，已有设置和配对会保留。[GitHub Releases](https://github.com/Roylyl/MacPlay/releases)

| 芯片 | 1.3.2安装包 |
| --- | --- |
| Apple芯片Mac（M系列） | `MacPlay-1.3.2-arm64.dmg` |
| Intel版Mac | `MacPlay-1.3.2-x86_64.dmg` |

安装包采用本地签名。若系统拦截启动，可在“系统设置→隐私与安全性”中允许打开。

### 连接iPhone

| 方式 | 操作 |
| --- | --- |
| USB直连 | 用数据线接入并解锁iPhone，按提示信任Mac。在“连接”页选“有线CarPlay”，多台设备接入时在“USB直连”中选定目标。 |
| 局域网无线 | 将两端接入同一局域网，在系统蓝牙设置中完成配对。在“连接”页选“无线CarPlay”，填写iPhone所用Wi-Fi的名称、密码与信道。配对过多台iPhone时可指定连接对象。 |

点击“启动接收”，按iPhone提示确认。收到画面后，MacPlay会自动打开CarPlay窗口。侧栏底部可查看连接状态。

## 主要功能

- 支持USB和无线CarPlay，记住上次成功连接的iPhone，可选插线自动启动和无线断线重连。
- 支持外接显示器、等比窗口、固定物理像素和全屏，显示实际接收帧率及音视频格式。
- 实时切换音频设备、调整媒体与通话音量，在Mac控制中心查看和控制正在播放的音乐。
- 支持简体中文、繁體中文、English和跟随系统，可从菜单栏控制后台接收。

## 模拟与输入

| 操作位置 | 用法 |
| --- | --- |
| CarPlay窗口 | 点击或拖动模拟触摸。滚轮转动旋钮，中键按压选择，右键返回。 |
| “模拟”页 | 可触发Siri、拖动旋钮或按按钮逐步转动，并可按住选择或发送返回。聚焦旋钮后，方向键用于转动，空格或回车用于按压。 |

“鼠标滚轮代替旋钮”和“鼠标右键返回”默认开启。可在“模拟”页分别反转滚轮的上下、左右方向，或关闭滚轮旋钮以恢复触摸滑动。按键与旋钮的映射可在同页展开查看。

## 连接设置

- USB自动启动在“连接→应用”中开启。MacPlay运行时会响应iPhone接入，已指定设备时只响应所选设备。
- Mac使用Wi-Fi时可点“读取当前网络”，密码可手填或点“读取已保存密码”。读取Wi-Fi名称需要定位权限，读取密码可能需要钥匙串授权。Mac走以太网时，手动填写iPhone所在Wi-Fi的信息。企业802.1X或网页登录网络请改用个人Wi-Fi或USB。
- 网卡默认自动选择。多网卡环境可展开“无线网络→手动选择网卡（高级）”，选择有可用IPv4或链路本地IPv6地址的网卡。使用Mesh网络时，MacPlay会在连接前刷新同一Wi-Fi的信道和BSSID，也可在“高级网络设置”中指定BSSID。
- 无线自动重连默认关闭。开启后，已成功建立的无线连接意外中断时会回连上次的iPhone，间隔依次为5、10、20、30、60秒，之后每60秒尝试一次。手动停止或关闭开关会取消重连。

## 显示与声音

“显示”页默认请求1280×720、60fps并优先使用内建显示器，还可选1920×1080、2560×1440、自定义或屏幕原生像素。普通窗口适配所选显示器并按比例缩放。开启“严格按屏幕物理像素显示”后，窗口尺寸固定，仍可移动。原生像素模式全屏显示并避开刘海。如无法确认显示器参数，可刷新或使用普通窗口。更改显示设置后点击“应用并重新连接”。

最高帧率可选30/60/90/120fps。120fps未启动视频时依次尝试90fps和60fps，90fps失败后尝试60fps。降档仅用于本次连接。实际接收帧率、解码帧率与视频尺寸可在“显示→流畅度→接收统计”查看。

视频编码由iPhone协商。收到H.265但解码失败时，MacPlay会按当前请求帧率用H.264重连一次。

CarPlay内的“设置→显示屏→智能缩放显示”会影响图标、文字和渲染尺寸。若希望按请求像素显示，可在CarPlay内关闭该功能后重新连接。

在“音频”页可实时调整媒体和通话音量，切换输入和输出设备。设备拔出后回退到系统默认设备。Mac控制中心显示歌曲、封面和进度，播放器支持跳转时可拖动系统进度条。

## 窗口与后台

鼠标移到CarPlay画面顶部即可唤出悬浮标题栏，可拖动窗口、最小化或关闭。指针停住且未拖动窗口时，标题栏会自动收起，移出顶部再移入即可重新唤出。

关闭画面时会确认断开，断开后回到连接主页。主窗口和画面窗口共用MacPlay的Dock入口，点击CarPlay中的MacPlay图标可返回主窗口。

新安装默认在关闭主窗口时询问。“连接→应用”可切换为保持后台运行或退出，也可更改MacPlay语言。保持后台运行后，可通过菜单栏图标打开窗口或启停接收。CarPlay内部语言跟随iPhone。

## 关于、更新与日志

“关于”页可查看版本和运行架构、检查GitHub发行版。自动检查默认开启，应用会按Mac芯片匹配安装包，经浏览器下载后可手动替换。

遇到连接或音视频问题时，可在“关于→日志”导出TXT日志或JSON诊断快照，再附上连接方式和具体表现。导出会过滤密码、密钥、IP地址和常见设备标识，发送前仍可自行核对。[问题反馈](https://github.com/Roylyl/MacPlay/issues)

## 认证与数据

安装包内置实验性认证材料，首次启动保留本机已有身份。也可在“关于→认证文件→导入认证文件”选择匹配且获准使用的`identity.pk8`与`certificate.p7b`。普通Apple开发者签名证书无法用于配件认证。公开分发前应确认材料权利。[认证来源](assets/authentication/SOURCE.txt)

Wi-Fi密码按网络名称保存在macOS钥匙串。旧版密码迁移成功后会从设置文件中移除。其他设置、设备记录和配对身份保存在Mac的应用支持目录。定位权限用于读取Wi-Fi信息，蓝牙和本地网络权限用于连接，麦克风权限用于通话和语音。

## 从源码构建

需要macOS、Xcode命令行工具、Node.js、pnpm、Rust、pkg-config及GStreamer开发SDK。将SDK的`lib/pkgconfig`加入`PKG_CONFIG_PATH`，在仓库根目录执行。

~~~sh
pnpm install
pnpm run build
~~~

默认按本机架构构建，可用`--arch=arm64`或`--arch=x64`指定架构。

~~~sh
pnpm run build -- --arch=arm64
~~~

构建生成`dist/MacPlay.app`和`dist/MacPlay-1.3.2-<arch>.dmg`，其中`<arch>`为`arm64`或`x86_64`。

## 更新日志

构建47修复了部分网络环境下的IPv6服务发现失败。

[1.3.2（构建47）发行说明](docs/RELEASE-1.3.2.md) · [完整更新日志](CHANGELOG.md)

## 其他平台

如果需要在其他设备上使用CarPlay，可以选择对应平台的项目。

| 项目 | 适用平台 | 连接方式 |
| --- | --- | --- |
| [WinPlay](https://github.com/Roylyl/WinPlay) | Windows10/11x64 | 本机移动热点或现有局域网无线连接 |
| [LinuxPlay](https://github.com/Roylyl/LinuxPlay) | Linux桌面（X11/XWayland） | 本机热点或现有局域网无线连接 |
| [AndroidPlay](https://github.com/Roylyl/AndroidPlay) | Android9及以上 | 系统热点与蓝牙无线连接 |

## 来源与许可

感谢[Artist-x的PR#6](https://github.com/Roylyl/MacPlay/pull/6)提供悬浮标题栏和后台窗口恢复改进，感谢[drewpall的PR#1](https://github.com/Roylyl/MacPlay/pull/1)提供Intel支持基础实现。

网络发现、连接可靠性、网络设置与外设模拟交互参考同系列[WinPlay](https://github.com/Roylyl/WinPlay)。

MacPlay基于[LIVI](https://github.com/f-io/LIVI)，参考[DiPlay](https://github.com/shihabal3amri/DiPlay)，保留LasseHeitgres及贡献者的版权和许可声明，见[NOTICE](NOTICE)。项目沿用GPL-3.0-or-later，见[LICENSE](LICENSE)。运行库许可位于`assets/licenses`与`assets/gstreamer/LICENSES`。

第三方组件、认证文件和商标分别适用各自权利条件。MacPlay是独立衍生项目，不代表Apple或上游作者，不声称获得MFi认证。分发修改版时应保留声明并提供适用许可证要求的对应源码与构建资料。

## 捐赠

如果MacPlay对你有帮助，欢迎支持项目的持续维护。应用侧栏的“捐赠”页也提供以下方式，收款码可点击放大。

<table>
  <tr>
    <th>微信支付</th>
    <th>支付宝</th>
    <th>AlipayHK</th>
  </tr>
  <tr>
    <td align="center"><a href="assets/donation/wechat.jpg"><img src="assets/donation/wechat.jpg" width="200" alt="微信支付收款码"></a></td>
    <td align="center"><a href="assets/donation/alipay.jpg"><img src="assets/donation/alipay.jpg" width="200" alt="支付宝收款码"></a></td>
    <td align="center"><a href="assets/donation/alipayhk.jpg"><img src="assets/donation/alipayhk.jpg" width="200" alt="AlipayHK收款码"></a></td>
  </tr>
</table>

<a href="https://paypal.me/RoyRoylyl"><img src="https://img.shields.io/badge/PayPal-RoyRoylyl-0070ba?style=flat-square" alt="通过PayPal捐赠"></a>
