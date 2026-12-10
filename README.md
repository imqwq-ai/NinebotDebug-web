# 九号调试 · NinebotDebug-web

> 一个跑在浏览器里的九号（Ninebot / Segway）电动车调试工具：**固件刷写、电池容量标定、灯条颜色、寄存器调试**。
> 不需要装 App，手机浏览器打开就能用；BLE 通信全部在本地完成，不上传任何车辆数据。

<p>
  <a href="https://ninebotdebug.netlify.app">
    <img alt="在线使用" src="https://img.shields.io/badge/%E5%9C%A8%E7%BA%BF%E4%BD%BF%E7%94%A8-ninebotdebug.netlify.app-2ee08a?style=for-the-badge">
  </a>
  <img alt="version" src="https://img.shields.io/badge/version-0.8.8-2ee08a?style=flat-square">
  <img alt="license" src="https://img.shields.io/badge/license-MIT-blue?style=flat-square">
  <img alt="vue" src="https://img.shields.io/badge/Vue-3-42b883?style=flat-square">
  <img alt="typescript" src="https://img.shields.io/badge/TypeScript-5-3178c6?style=flat-square">
</p>

### 👉 立即体验：<https://ninebotdebug.netlify.app>

- 安卓 Chrome / 桌面 Chrome、Edge 直接打开
- iOS 需支持 Web Bluetooth 的浏览器（推荐 **Bluefy**），页面内已有引导与 App Store 链接

如果这个项目帮到你，欢迎点个 **Star** ⭐ —— 是我继续维护的动力。

仓库：<https://ninebotdebug.netlify.app/repo> · 问题反馈：<https://ninebotdebug.netlify.app/issues>

<!-- 截图：iPhone 17 Pro 实机整屏，四张一行、带间隔 -->
<p align="center">
  <a href="docs/shot-1-connect.png"><img src="docs/shot-1-connect.png" width="21%" alt="连接车辆"></a>&nbsp;&nbsp;
  <a href="docs/shot-2-firmware.png"><img src="docs/shot-2-firmware.png" width="21%" alt="固件方案"></a>&nbsp;&nbsp;
  <a href="docs/shot-3-battery.png"><img src="docs/shot-3-battery.png" width="21%" alt="电池容量"></a>&nbsp;&nbsp;
  <a href="docs/shot-4-about.png"><img src="docs/shot-4-about.png" width="21%" alt="关于"></a>
</p>

<p align="center"><sub>连接车辆 · 固件方案 · 电池容量 · 关于　（iPhone 17 Pro 实机尺寸 402×874，点击看大图）</sub></p>

---

## 功能

| 模块 | 说明 |
|---|---|
| **连接车辆** | 扫描 / 系统选择器，默认只显示九号车型 SN 前缀的设备；支持直连上次设备 |
| **认证与配对** | Encryption2 认证；首次用「临时配对」在车上按确认键，密钥存本机浏览器，之后免按键 |
| **固件方案** | 按车型筛选（6 套方案），带 SHA 校验标识；DIS / TFT 两类板卡；刷写含进度与中断提示 |
| **电池容量（BFG）** | 读当前容量档 / SOC / 实测容量 / 仪表电压；改档后自动回读校验；原值自动备份可恢复 |
| **灯条颜色** | 两侧 RGB 同时下发（handle 142 / 157），5 个快捷测试色、两个排障开关 |
| **调试台** | 按模块读寄存器、手工发帧、原始 BLE 收发抓包 |
| **日志** | 分级着色、自动跟随滚动、一键清空 |
| **其他** | 深浅双主题（跟随系统）、PWA 可添加到桌面、协议自检、风险提示闸门 |

### 支持的车型（SN 前缀）

| 前缀 | 车型 | 内置固件方案 |
|---|---|---|
| `0WDA` | MzMIX 2024 | ✅ MZ MIX 2024 |
| `2PDE` | MzMIX 2025 | ✅ MZ MIX 25 |
| `2PDA` | MzMAX 2025 / MMAX2 110P | — |
| `2PDD` | Mz110 | — |
| `2VDA` | MMAX110 Mk2 | — |
| `1RDA` | MMAX2 110P | ✅ Mmax2 110P |
| `1RDF` | MMAX2 110P EVA | ✅ Mmax2 110P |
| `N4DE` / `N4DI` | Dz110P / Dz110P Mk2 | — |
| `1PDB` | Kz110 | — |
| `0KDK` | F2z110 MAX | ✅ F2z 110 MAX |
| `0MDA` | Cz90 | — |
| `26DA` | Fz1 60 | — |
| `36DB` / `36DC` | Fz3 110 / Fz3 30 | — |
| `3QDB` | Fz5 110 | — |
| `4LDA` / `4LDB` | Mz3 30 / Mz3 30 闪骑 | ✅ MZ3 30 |
| `2HDC` | N3 70c | — |
| `NADB` | A35+ | — |

> 前缀表取自上游 NinebotDebug 的 `MODEL_ENTRIES`。没有内置固件的车型仍可连接、读寄存器、调灯条与容量档。

---

## 使用流程

```
① 仪表通电（车辆静止、撑好脚撑）
② 点「连接车辆」→ 系统选择器里选广播名 = 车辆 SN 的设备
③ 连接后自动读身份（0x5B），显示 SN 与车型
④ 首次使用：点「临时配对认证」→ 仪表闪灯/响提示 → 60 秒内按车上确认键
   以后重连：直接点「用已保存密钥认证」，免按键
⑤ 认证通过后即可刷写固件 / 调容量档 / 改灯条颜色
```

配对细节与排障见页面内「配对步骤说明」，或 [docs/DEPLOY.md](docs/DEPLOY.md)。

---

## 本地开发

```powershell
# 环境：Node 20+ / pnpm 8+
pnpm install
pnpm dev        # https://localhost:5173（自签证书，手机可访问）
pnpm test       # 15 项单元测试（协议 + 移植版一致性）
pnpm build      # vue-tsc 类型检查 + 打包到 dist/
```

> **为什么 dev 是 HTTPS**：Web Bluetooth 要求安全上下文。手机通过局域网 IP 访问时只有 HTTPS 才算安全上下文；
> 自签证书首次需在浏览器点「高级 → 继续前往」。

---

## 项目结构

```
src/
├─ protocol/
│  ├─ vendor/          # 上游 BLE 协议的逐字节移植（client / encryption2 / crypto / constants / bfg）
│  ├─ bfg.ts           # 容量档计算（profile 编解码、容量表）
│  ├─ frame.ts         # 帧构造与切帧（链路长度 = LEN + 13）
│  ├─ constants.ts     # UUID / 模块号 / 寄存器
│  └─ types.ts
├─ composables/        # useClient（状态映射）、useTheme、usePwa、useToast
├─ data/               # 车型、SN 前缀、固件清单与中文名
├─ services/           # 固件下载校验、本地存储、协议自检
├─ components/         # RiskDialog（通用二次确认弹窗）
├─ pages/MainPage.vue  # 单页：连接 → 固件 → 灯条 → 电池 → 调试台 → 日志 → 关于
├─ styles/             # base.css（主题令牌）+ sections.css（分区组件）
└─ core/               # AES-128 / SHA-1 / 字节工具
public/
├─ sw.js               # Service Worker（Bluefy 等 WebView 自动跳过）
├─ manifest.webmanifest
└─ diag.html           # 纯静态环境自检页，排查加载/蓝牙问题
```

---

## 协议要点（读代码前先看这段）

- **帧格式**：`5A A5 | LEN | DST | SRC | CMD | INDEX | DATA…`
  - 明文长度 = `LEN + 7`，**链路长度 = `LEN + 13`**（含 4 字节 MAC + 2 字节计数器）
  - 这一条写错会导致「车能连上但读不到身份」，是本项目踩过的最大坑
- **Encryption2**
  - 初始 mask = `AES128(SHA1(广播名前 16 字节 ‖ APK_CONSTANT)[:16], APK_CONSTANT)`
  - 会话密钥 = `SHA1(password16 ‖ authParam16)[:16]`，CTR 模式 + 4 字节 MAC
  - 广播名就是密钥来源：**选错设备必然认证失败**
- **时序**：无应答写后需 8ms 间隔；写入必须串行；收到帧后要同步本地 counter

---

## 部署

```powershell
# 一键发布（普通 push 不会自动构建，只有这个脚本会）
$env:NETLIFY_AUTH_TOKEN = "nfp_xxx"   # Netlify → User settings → Applications
$env:GITHUB_TOKEN = "ghp_xxx"         # 仅在 -Push 时需要
.\scripts\publish.ps1 -Push
```

站点默认 `stop_builds = true`：**普通 `git push` 不会触发部署**，避免误占构建额度。
发布脚本流程：解锁 → 触发构建 → 等就绪 → 重新上锁 → 核对线上资源指纹。

更多见 [docs/DEPLOY.md](docs/DEPLOY.md)。

---

## 免责声明

- 本工具会通过 BLE **写入固件**、修改 BGF 计量模块的容量/电压档、控制灯条，属于对车辆的实质性修改。
- 写错车型、板卡或固件，可能导致仪表黑屏、整车无法上电，需拆机或编程器恢复。
- 刷写期间请保持车辆通电，不要退出页面、关闭浏览器或离开蓝牙范围。
- 本项目按 **MIT** 许可分发，作者不对固件、车辆、数据或任何人身与财产损失负责。继续使用即表示你自愿承担全部风险。
- 请仅对自己的车辆操作。

## 鸣谢

- **[EVWD1337（恶世）](https://github.com/EVWD1337/NinebotDebug)** —— 上游 NinebotDebug（MIT）：本项目的 BLE 协议实现、固件清单与刷写流程均移植自该仓库
- **sunce66666666 / Ninebot-BFG-Calibration** —— BFG 计量模块标定思路（MIT）

## License

[MIT](LICENSE) © 2026 NinebotDebug-web contributors
