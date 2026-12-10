# CampusStream (`v1.8.1`)

面向高校校园网多网卡环境的低延迟远程桌面系统——无需公网服务器中转，即使电脑同时开着 Clash / Mihomo TUN 或校园 VPN，也能通过物理校园网卡直连实现 **Windows 互控**、**Android 手机/平板** 与 **Huawei MatePad（HarmonyOS 5.x/6.x）远程控屏**。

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
- **Android 原生端（含卓易通容器适配）+ HarmonyOS `/harmony/` 平板 PWA**
  - Android 原生端支持虚拟鼠标/直触/触控板、完整物理键鼠（插拔不断连、5 键鼠标与横向/纵向滚轮）、实时输入法同步及 **「鸿蒙兼容模式」**（自动切换 `TextureView` 回退与 4 档解码阶梯，防止容器黑屏 `0fps` 误切 WSS）。
  - 新增 **`/harmony/` 华为鸿蒙平板 PWA**（HarmonyOS 5.x/6.x 华为浏览器 ArkWeb 横屏全屏），内置 `WebCodecs` 硬/软解、`MSE fMP4` 与 2D 诊断 4 档管线，另保留 `/mobile/` 供 iPadOS/手机临时访问。

---

## 界面预览

> 界面截图目录：[`docs/screenshots/`](docs/screenshots/)（实机界面截图将随后续 Release 更新补充）。

- **Windows 桌面端**：首次使用角色引导（共享本机 / 远程控制），「首页 · 连接 · 设置」三标签布局（首页附一键复制 `/harmony/` 鸿蒙平板直连地址），支持托盘驻留、信任设备管理与审计日志查看。
- **Android / HarmonyOS 平板端**：横屏低延迟画布搭配自动隐藏悬浮工具栏、实时解码器诊断 HUD（含 **「复制诊断」** 与 **「重置解码器」**）及外接磁吸键盘/鼠标支持。

---

## 30 秒快速开始

前往 GitHub Releases 下载对应版本的 `v1.8.1` 发行包即可直接使用，无需搭建源码环境：

| 端侧 | 下载产物 / 访问方式 | 适用说明 |
|---|---|---|
| **Windows 安装版（推荐）** | `CampusStream-Setup-1.8.1.exe` | 支持自定义安装目录，安装时自动写入**仅限私网作用域**的防火墙规则 |
| **Windows 便携版** | `CampusStream-1.8.1-win-x64-portable.zip` | 解压即用 `CampusStream.exe`；若防火墙拦截，在「设置 -> 高级与诊断」一键修复规则 |
| **Android 手机 / 平板 / 卓易通容器** | `CampusStream-android.apk` | 支持 Android 8.0+ 与 HarmonyOS 卓易通容器（设置可开 **「鸿蒙兼容模式」**），免装根证书 |
| **HarmonyOS 平板专版 PWA（推荐纯血鸿蒙）** | `https://<PC-IP>:48443/harmony/` | MatePad HarmonyOS 5.x/6.x 华为浏览器（ArkWeb）直连全屏 PWA，支持磁吸键盘与蓝牙鼠标 |
| **通用浏览器 PWA 备用端** | `https://<PC-IP>:48443/mobile/` | 适用 iPadOS / 手机临时网页访问，首次需按页面提示导入受限 `/ca.crt` |

---

## 3 步完成配对连接

### 第 1 步：在被控 Windows 电脑开启共享

1. 运行 **CampusStream**，按首次引导选择 **「共享本机电脑」**（或切换至 **「首页」**）。
2. 点击 **「开启本机共享」**（全新安装默认关闭 `autoStartHost` 与固定 PIN 无人值守）。
3. 页面随即生成物理校园网 IP、5 分钟轮换 6 位配对码、`campusrdp://v2/...` 二维码与 **`https://<PC-IP>:48443/harmony/`** 平板直连地址；新设备配对需在置顶弹窗点击确认。

### 第 2 步：在主控端扫码或输入 PIN 连接

- **Huawei MatePad（HarmonyOS 5.x/6.x 华为浏览器 `/harmony/` PWA）**：
  1. 同一校园网下在华为浏览器打开 `https://<PC-IP>:48443/harmony/`（访问根路径 `/` 也会自动识别 HarmonyOS/ArkWeb 跳转）。
  2. 首次需先设置平板锁屏密码并下载受限 `/ca.crt`，打开平板 *设置 -> 安全与隐私 -> 更多安全设置 -> 加密和凭据 -> 安装证书 -> CA 证书* 完成信任，**彻底重启华为浏览器**后确认锁图标正常，点击浏览器菜单 **「添加到桌面」** 以全屏横屏运行。
  3. 输入 6 位配对码或粘贴 `campusrdp://v2/...` 链接即可连接（同源 `wss://` 通信，支持记住受信任设备）。
- **Android 手机 / 平板 / 卓易通容器（`CampusStream-android.apk`）**：
  1. 打开 App 点击 **「扫码配对」** 扫描二维码（或手动输入校园网 IP 与 6 位 PIN），首次确认并信任主机 TLS 指纹即可（**无需安装系统根证书**）。
  2. 若运行在 HarmonyOS 卓易通等兼容容器中，建议在设置抽屉保持/开启 **「鸿蒙兼容模式」** 以启用 `TextureView` 渲染并绕开容器 HWC 黑屏。
- **另一台 Windows 电脑 / 通用浏览器 `/mobile/`**：
  1. Windows 客户端切换到 **「连接」** 粘贴 `campusrdp://v2/...` 或输入 IP + 配对码（支持 WoL 唤醒）。
  2. iPadOS / Android 浏览器访问 `https://<PC-IP>:48443/mobile/`，导入 365 天受限 `/ca.crt` 后刷新使用。

### 第 3 步：流畅操控与随时踢出断开

- **HarmonyOS `/harmony/` & Android 外接键鼠**：支持华为磁吸键盘与蓝牙鼠标/触控板，使用 `Ctrl+Alt+Shift+P` 切换鼠标锁定、`Ctrl+Alt+Shift+Q` 紧急释放全部卡住按键与锁定、`Ctrl+Alt+Shift+K` 呼出设置抽屉（保留全部 `F1–F12` 键，不占用裸 `F9`）；顶栏支持切换 Win32 直通 / 本地输入法及 **「复制诊断」**。
- **Android 触屏操控**：默认 `虚拟鼠标` 模式（顶栏可切 `鼠标 / 直触 / 触控板`）；底部 `⌨` 按钮调出实时拼音同步与自定义快捷键。
- **被控端一键断开**：远端连入期间，被控电脑主屏顶部强制展示 **「正在被 <设备名/IP> 远程控制 · [一键断开]」**。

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
| **HarmonyOS `/harmony/`** | `Ctrl+Alt+Shift+P` / `Q` / `K` | 切换指针锁定 / 紧急释放全按键与锁定 / 开关侧边抽屉（完整保留 `F1–F12`） |
| **HarmonyOS `/harmony/`** | 顶栏 HUD `请求关键帧` / `重置解码器` / `复制诊断` | 手动切换解码档位（HW/SW/MSE/诊断）并一键导出排障摘要 |
| **Android 触屏 / 键鼠** | 悬浮条 `左键·滚轮·右键` / 双指捏合 | 虚拟鼠标精准操作、局部 `1x–5x` 缩放；接蓝牙鼠标时自动隐藏虚拟栏并支持 5 键与滚轮 |
| **Windows 控屏** | `Ctrl+Alt+Shift+P/Q` 或 `F9` | 切换相对鼠标锁定 / 紧急释放卡住按键与鼠标锁定；支持文件拖拽上传 |

---

## 校园网安全模型（Campus LAN Security Model）

1. **TLS 指纹锁定 + 365 天私有网段限制 CA**：Windows 与 Android 原生客户端直接校验主机证书 **SHA-256 指纹**，**无需安装 Root CA**；仅浏览器 PWA（`/harmony/`、`/mobile/`）需下载 `/ca.crt`。该 Root CA 有效期 **365 天** 且写入 RFC 5280 `nameConstraints`（仅限 `10.0.0.0/8`、`172.16.0.0/12`、`192.168.0.0/16`、`127.0.0.0/8` 与 `localhost`/`.local`），无法签发公网域名证书。
2. **未鉴权状态脱敏与防暴力破解**：未鉴权 `GET /api/status` 仅返回端口与指纹；拦截弱 PIN，单 IP 指数退避（`30s -> 60s -> 120s -> 300s`），1 分钟内跨 IP 累计 15 次失败全局锁定 2 分钟。
3. **Clash / Mihomo TUN 旁路与作用域防火墙**：`IP_UNICAST_IF = 31` 与代理清洗确保流量不误入 `198.18.0.0/15`（`Meta` TUN）或 `Sangfor aTrust`；防火墙入站规则严格限定 `LocalSubnet` 与 RFC 1918 私网段。
4. **被控可见性与脱敏审计日志**：被控端顶部强制显示控屏提示与 **[一键断开]**，事件脱敏记录于 `%LOCALAPPDATA%\CampusStream\audit.log`。

---

## 常见问题（FAQ）

### Q：用 Windows 客户端或 Android APK 时需要安装 `/ca.crt` 根证书吗？
不需要。原生客户端采用证书 SHA-256 指纹锁定；仅平板/手机浏览器访问 `/harmony/` 或 `/mobile/` PWA 时才需要安装受限 `/ca.crt`。

### Q：华为 MatePad（纯血鸿蒙 5.x/6.x 或卓易通容器）黑屏 `0fps` 或磁吸键盘断连怎么办？
纯血鸿蒙推荐直接用华为浏览器访问 `https://<PC-IP>:48443/harmony/`（内建 WebCodecs 硬/软解 → MSE fMP4 → 诊断 4 档自动降级，若 MSE 不支持 HEVC 会自动请求切换 H.264）。若使用卓易通容器 APK，请在设置开启 **「鸿蒙兼容模式」**（切换 `TextureView` 渲染并屏蔽容器解码假丢包误切 WSS），配合 **「复制诊断」** 可导出解码器状态。

### Q：同一校园网连不上、提示 UAC 点不动或开着 Clash / VPN 怎么办？
点击桌面端 **「一键修复校园网防火墙」** 并确认路由器关闭 AP 隔离；CampusStream 会自动剔除 `198.18.0.0/15` 与 `Sangfor aTrust` 并以 `IP_UNICAST_IF = 31` 锁定物理网卡。仅操作管理员窗口时使用 **「以管理员权限重启」**。

### Q：为什么默认不自动共享？电脑休眠或息屏后还能连上吗？
为避免在公共校园网未经确认暴露端口，全新安装默认关闭 `autoStartHost`（首次手动开启后可按提示启用）。被控端内置 `DISPLAY_WAKING` 息屏唤醒与断流自动重连机制，远控端在唤醒期间显示短暂状态条并在首帧恢复后自动消失。

---

## 仓库目录速览

| 目录 | 说明 |
|---|---|
| `apps/windows-desktop/` | Windows Electron 一体桌面端（托盘、防火墙修复、置顶控制浮条与 NSIS 打包） |
| `apps/android-client/` | Android 原生 Kotlin 客户端（4 档 `MediaCodec`、`TextureView` 容器兼容、物理键鼠与输入法同步） |
| `client-harmony/` | HarmonyOS 5.x/6.x 华为浏览器横屏 PWA（4 档视频管线、纯 JS fMP4 live muxer 与磁吸键鼠适配） |
| `host-agent/` & `transport/` | Python 采集编码引擎与 Node.js TLS/WSS/UDP 服务端（`CRCF` FEC、`/harmony/` 路由与鉴权防爆破） |
| `network/` | 离线校园物理网卡识别、`IP_UNICAST_IF = 31` 路由钉选与 365 天受限 Root CA |

---

## 开发者与源码构建

如需从源码运行调试、执行全量测试或查看真机实测清单，请参阅 **[`docs/DEVELOPMENT.md`](docs/DEVELOPMENT.md)**（Windows PowerShell 请使用 `npm.cmd`）。

延伸技术文档：
- [`docs/CAMPUS_NETWORK.md`](docs/CAMPUS_NETWORK.md) — 校园多网卡隔离与 `IP_UNICAST_IF = 31` 路由实测
- [`docs/OSS_EVALUATION.md`](docs/OSS_EVALUATION.md) — 开源远程桌面方案评估与洁净自研架构说明
- [`docs/SUPER_SCREEN_EVALUATION.md`](docs/SUPER_SCREEN_EVALUATION.md) — 多显示器拓扑与虚拟屏准入评估

---

## 开源许可与第三方声明

- 本仓库第一方源码采用 **[MIT License](LICENSE)**（Copyright 2026 Autumn620 & CampusStream Contributors）。
- Windows 发行包内随附的外部命令行二进制 **FFmpeg**（`Gyan.FFmpeg 9.1-essentials_build`）采用 **GNU GPL v3**（[`vendor/ffmpeg/LICENSE`](vendor/ffmpeg/LICENSE)），仅以独立外部子进程通过管道调用。
- 全部 Node.js、Electron、Python、PyInstaller（GPL-2.0 with Bootloader Exception）及 Android 开源依赖声明见 **[`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)**。
