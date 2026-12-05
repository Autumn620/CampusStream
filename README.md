# CampusStream (`v1.8.0`)

面向高校校园网多网卡环境的低延迟远程桌面系统——无需公网服务器中转，即使电脑同时开着 Clash / Mihomo TUN 或校园 VPN，也能通过物理校园网卡直连实现 **Windows 互控** 与 **Android 手机 / 平板远程控屏**。

---

## 核心特性

- **动态配对授权、信任设备凭证与文件互传（`v1.8.0`）**
  - 新增 5 分钟动态轮换配对码、被控端置顶审批弹窗（30 秒超时默认拒绝）、已信任设备免密重连与一键吊销（`DEVICE_REVOKED`），固定 PIN 改为高风险无人值守可选开关（默认关闭）。
  - 内置局域网高速文件共享与拖拽上传（`POST /api/files/upload`）、`campusrdp://v2` 配对协议、WoL 局域网唤醒与三阶段校园网连通性诊断；Meta TUN（`198.18.0.0/15`）始终拦截，校园 VPN 网卡按需可选放行。
- **物理校园网卡直连，无视 TUN / 代理拦截**
  - 基于 Winsock `IP_UNICAST_IF = 31` 将媒体与控制流量严格钉选到物理有线或 Wi-Fi 网卡。
  - 自动过滤 `Meta` TUN（`198.18.0.0/15`）、`Sangfor aTrust` 与本地 HTTP 代理（`127.0.0.1:7897`），**零公网中转、零公网 IP 探测**。
- **硬件加速低延迟与抗 Wi-Fi 丢包**
  - 被控端使用 Windows `ddagrab` + NVIDIA NVENC（自动回退 `libx264` CPU 编码），支持 `smooth` / `balanced` / `ultra` / `max` 4 档画质在线无缝切换。
  - UDP 链路内置 `18` 字节 **`CRCF` 交织异或前向纠错（FEC）** 与开机/休眠息屏 `DISPLAY_WAKING` 自动唤醒恢复。
- **自包含打包，免配置 Python / FFmpeg**
  - Windows 安装包与便携版已内置独立 `campus-host-agent.exe` 与便携 FFmpeg，不依赖开发机 `.venv` 或 `uv` 环境。
- **原生 Android 端 + 浏览器 PWA 备用端**
  - Android 原生端支持 `虚拟鼠标 / 直触 / 触控板`、双指缩放、实时系统输入法同步（`ImeSyncEngine`）、自定义组合快捷键与 VSync 平滑锁帧（`H.264` / `H.265`）。
  - 另内置 `/mobile/` 浏览器 PWA，方便 iPadOS 或免安装临时访问。

---

## 界面预览

> 界面截图目录：[`docs/screenshots/`](docs/screenshots/)（实机界面截图将随后续 Release 更新补充）。

- **Windows 桌面端**：首次使用角色引导（共享本机 / 远程控制），全新「首页 · 连接 · 设置」三标签极简布局与 3 档画质预设（`smooth` / `balanced` / `ultra`），支持托盘驻留、信任设备管理与审计日志查看。
- **Android 原生端**：横屏低延迟画布搭配可拖拽悬浮鼠标条、贴合键盘顶部的实时拼音/热键辅助栏与右上角性能 HUD。

---

## 30 秒快速开始

前往 GitHub Releases 下载对应版本的 `v1.8.0` 发行包即可直接使用，无需搭建源码环境：

| 端侧 | 下载产物 | 适用说明 |
|---|---|---|
| **Windows 安装版（推荐）** | `CampusStream-Setup-1.8.0.exe` | 支持自定义安装目录，安装时自动写入**仅限私网作用域**的防火墙规则 |
| **Windows 便携版** | `CampusStream-1.8.0-win-x64-portable.zip` | 解压即用 `CampusStream.exe`；若防火墙拦截，在「设置 -> 高级与诊断」一键修复规则 |
| **Android 手机 / 平板端** | `CampusStream-android.apk` | 支持 Android 8.0（API 26）及以上系统，扫码或输入 PIN 直连，免装根证书 |
| **浏览器 PWA 备用端** | `https://<被控端IP>:48443/mobile/` | 适用 iPadOS / 临时网页访问，首次需按页面提示导入受限 `/ca.crt` |

---

## 3 步完成配对连接

### 第 1 步：在被控 Windows 电脑开启共享

1. 运行 **CampusStream**，按首次引导选择 **「共享本机电脑」**（或切换至 **「首页」**）。
2. 点击 **「开启本机共享」**。
   - 出于校园网安全考虑，全新安装默认 `autoStartHost: false` 且关闭固定 PIN 无人值守；首次手动开启后会提示是否启用自动就绪。
3. 页面随即生成当前物理校园网 IP、5 分钟轮换 6 位配对码、`campusrdp://v2/...` 二维码与链接；新设备配对时需您在置顶弹窗点击确认。

### 第 2 步：在主控端扫码或输入 PIN 连接

- **Android 手机 / 平板**：
  1. 打开 App 点击 **「扫码配对」** 扫描桌面端二维码（或手动输入校园网 IP 与 6 位 PIN）。
  2. 首次连接同一台电脑时，确认并信任主机 TLS 证书指纹即可（**无需安装系统根证书**）。
- **另一台 Windows 电脑**：
  1. 打开 CampusStream 切换到 **「连接」**。
  2. 粘贴 `campusrdp://v2/...` 链接，或输入对端 IP + 6 位动态配对码（已信任设备直接免密重连，关机后可用 WoL 远程唤醒）。
- **浏览器 PWA 备用端（iPadOS / 免装 App）**：
  1. 同一校园网下用浏览器打开 `https://<被控端IP>:48443/mobile/`。
  2. 点击下载受限 `/ca.crt` 根证书，并在系统证书管理中安装并开启信任：
     - **iOS / iPadOS**：Safari 下载描述文件 -> *设置 -> 通用 -> VPN 与设备管理* 安装 -> *关于本机 -> 证书信任设置* 中开启完全信任。
     - **Android Chrome / Edge**：*设置 -> 安全 -> 加密与凭据 -> 安装证书 -> CA 证书* 选择 `campusstream-root-ca.crt`。
  3. 刷新 `https://<被控端IP>:48443/mobile/`（确认锁图标正常），输入 6 位 PIN 即可使用，并可添加到主屏幕作为独立 PWA。

### 第 3 步：流畅操控与随时踢出断开

- **Android 端操控**：默认处于 `虚拟鼠标` 模式（带可视光标与悬浮左/右/滚轮条），顶栏可一键切换 `鼠标 / 直触 / 触控板`；点击底部 `⌨` 按钮可调出实时系统输入法同步与自定义快捷键。
- **Windows 端操控**：默认使用 `Ctrl+Alt+Shift+` 作为控制栏/全屏/强解热键前缀（可在设置切回旧版 `Alt+Shift+`），支持文件直接拖拽上传与断线原因中文横幅提示。
- **被控端一键断开**：只要有远端设备连入，被控电脑主屏顶部会显示置顶提示条 **「正在被 <设备名/IP> 远程控制 · [一键断开]」**，点击即可立即断开会话并释放所有按键。

---

## 画质预设与常用操作速查

### 画质预设（远控期间可实时切换，零断线）

| 预设档位 | 分辨率与帧率 | 码率与模式 | 适用场景 |
|---|---|---|---|
| `smooth` | `1280x720 @ 30fps` | `4 Mbps`（`VBR`） | 宿舍/教学楼弱网或省流量 |
| `balanced` *(默认)* | `1920x1080 @ 60fps` | `12 Mbps`（`VBR`） | 日常办公、写代码、浏览器阅读 |
| `ultra` | `2560x1440 @ 60fps` | `25 Mbps`（`VBR` 零拷贝） | 高清桌面、视频预览、高分屏 |
| `max` | `2560x1440 @ 60/120fps` | `120 Mbps`（`CBR`，最高 `250 Mbps`） | 有线校园网极限低延迟与高帧率操控 |

### 常用手势与快捷键

| 平台 | 操作 / 快捷键 | 功能说明 |
|---|---|---|
| **Android 触屏** | 单指拖动 / 悬浮条 `左键·滚轮·右键·拖选` | 虚拟鼠标精准点击、拖拽框选与网页滚动 |
| **Android 触屏** | 双指捏合 / 双指拖动 | `1x–5x` 画面放大与局部细节平移 |
| **Android 键盘** | 底部 `⌨` 按钮 + `[实时 / 草稿]` | 本地拼音组词上屏、换行/退格与 `Ctrl/Alt/Win` 单次或锁定组合键 |
| **Windows 控屏** | `F9` / `Ctrl+Alt+Shift+Q` | 切换相对鼠标锁定 / 紧急释放卡住按键与鼠标锁定 |
| **Windows 控屏** | 顶部居中拉手 + 右侧抽屉 | 切换画质、通道（`UDP` / `WSS`）、自定义组合快捷键与显示刷新率 |

---

## 校园网安全模型（Campus LAN Security Model）

CampusStream 默认运行在多人共用的开放校园局域网环境中，围绕「最小暴露 + 透明可控」设计了 4 层防护：

1. **TLS 指纹锁定 + 可选 365 天私有网段限制 CA**
   - Windows 与 Android 原生客户端直接校验主机证书 **SHA-256 指纹（Pinned TLS）**，**完全不需要在系统安装 Root CA**。
   - 仅浏览器 PWA（`/mobile/`）需要下载 `/ca.crt`。`v1.7.0` 生成的本地 Root CA 有效期缩短为 **365 天**，并强制写入 RFC 5280 `nameConstraints`（仅允许 `10.0.0.0/8`、`172.16.0.0/12`、`192.168.0.0/16`、`127.0.0.0/8` 以及 `localhost` / `.local`），无法被用于签发任何公网域名证书。
   - 老版本升级用户若检测到缺少 `nameConstraints` 的旧 CA，桌面端会提示一键轮换升级。
2. **未鉴权状态脱敏与防暴力破解**
   - 未经认证的远端请求访问 `GET /api/status` 仅返回服务端口与 TLS 指纹，绝不泄露主机名、显示器、网卡列表、在线设备或 PIN。
   - 拦截 `123456` / `000000` / `520520` 等弱 PIN；单 IP 连续输错触发指数退避锁定（`30s -> 60s -> 120s -> 300s`），1 分钟内跨 IP 累计 15 次失败触发全局锁定 2 分钟。
3. **Clash / Mihomo TUN 旁路与作用域防火墙**
   - `IP_UNICAST_IF = 31` 与代理环境变量清洗确保流量绝不误入 `198.18.0.0/15`（`Meta` TUN）或本地代理端口。
   - 安装包及桌面端 **「一键修复校园网防火墙」** 写入的入站规则严格限定 `remoteip` 为 `LocalSubnet` 与 RFC 1918 私网段，绝不对公网开放 `Any` 来源。
4. **被控可见性与脱敏审计日志**
   - 远控连接建立后，被控端主屏顶部强制展示置顶控制指示条（`control_indicator`）及红色 **[一键断开]** 按钮。
   - 所有登录、失败、锁定与踢出事件均脱敏写入 `%LOCALAPPDATA%\CampusStream\audit.log`（绝不写入明文 PIN 或 Token）。

---

## 常见问题（FAQ）

### Q：用 Windows 客户端或 Android APK 时需要安装 `/ca.crt` 根证书吗？
不需要。原生客户端采用证书 SHA-256 指纹锁定（Pinned TLS），扫码或首次确认指纹即可直连；只有使用手机/平板浏览器访问 `/mobile/` PWA 时才需要安装 `/ca.crt`。

### Q：Windows 安装版和便携版有什么区别？
安装版提供向导式安装、桌面/开始菜单快捷方式，并在安装时自动配置好 RFC 1918 私网作用域防火墙规则；便携版解压即用，若首次被 Windows 防火墙拦截，在桌面端点击 **「一键修复校园网防火墙」** 即可一键补齐规则。

### Q：同一校园网连不上或提示超时怎么办？
请先在被控 Windows 端点击 **「一键修复校园网防火墙」**，并确认双方都在校园内网（关闭手机流量）；若同接一个宿舍路由器且无法互通，请在路由器设置中关闭 **AP 隔离（客户端隔离）**。

### Q：电脑开了 Clash / Mihomo TUN 或校园 VPN 会导致流量绕公网吗？
不会。CampusStream 会离线识别并剔除 `198.18.0.0/15`（`Meta` TUN）与 `Sangfor aTrust` 等虚拟网卡，通过 `IP_UNICAST_IF = 31` 锁定物理网卡直连。

### Q：遇到 Windows UAC 弹窗或管理员窗口点不动怎么办？
由于 Windows UIPI 安全隔离，普通权限进程无法向 UAC 安全桌面或管理员窗口注入鼠标键盘。仅在需要远程操作高权限软件时，点击「共享本机」中的 **「以管理员权限重启」** 即可。

### Q：为什么软件打开后默认没有自动开始共享？
为防止全新安装后在公共校园网未经确认就暴露端口，`v1.7.0` 全新安装默认关闭 `autoStartHost`。你只需在首次手动开启共享后，按提示选择是否启用「以后启动自动共享」。

### Q：休眠唤醒或开机黑屏息屏后还能连上吗？
可以。被控端内置 `DISPLAY_WAKING` 自动唤醒与断流退避重启机制，桌面启动器也会在开机等待网卡分配 IP 期间自动重试；远控端在唤醒期间会显示短暂状态条并在首帧恢复后自动消失。

---

## 仓库目录速览

| 目录 | 说明 |
|---|---|
| `apps/windows-desktop/` | Windows Electron 一体桌面端（托盘、防火墙修复、置顶控制浮条与 NSIS 打包） |
| `apps/android-client/` | Android 原生 Kotlin 客户端（`MediaCodec`、输入法同步、自定义快捷键） |
| `host-agent/` & `transport/` | Python 采集编码引擎与 Node.js TLS/WSS/UDP 服务端（`CRCF` FEC + 鉴权防爆破） |
| `network/` | 离线校园物理网卡识别、`IP_UNICAST_IF = 31` 路由钉选与 365 天受限 Root CA |

---

## 开发者与源码构建

如需从源码运行调试、执行全量测试或自行编译打包，请参阅 **[`docs/DEVELOPMENT.md`](docs/DEVELOPMENT.md)**（在 Windows PowerShell 中运行 Node 脚本请使用 `npm.cmd`）。

延伸技术文档：
- [`docs/CAMPUS_NETWORK.md`](docs/CAMPUS_NETWORK.md) — 校园多网卡隔离与 `IP_UNICAST_IF = 31` 路由实测
- [`docs/OSS_EVALUATION.md`](docs/OSS_EVALUATION.md) — 开源远程桌面方案评估与洁净自研架构说明
- [`docs/SUPER_SCREEN_EVALUATION.md`](docs/SUPER_SCREEN_EVALUATION.md) — 多显示器拓扑与虚拟屏准入评估

---

## 开源许可与第三方声明

- 本仓库第一方源码采用 **[MIT License](LICENSE)**（Copyright 2026 Autumn620 & CampusStream Contributors）。
- Windows 发行包内随附的外部命令行二进制 **FFmpeg**（`Gyan.FFmpeg 9.1-essentials_build`）采用 **GNU GPL v3**（[`vendor/ffmpeg/LICENSE`](vendor/ffmpeg/LICENSE)），仅以独立外部子进程通过管道调用，不与主体代码静态或动态链接。
- 全部 Node.js、Electron、Python、PyInstaller（GPL-2.0 with Bootloader Exception）及 Android 开源依赖声明见 **[`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)**。
