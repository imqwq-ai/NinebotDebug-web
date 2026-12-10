# 部署说明

支持两种 HTTPS 部署方式（Web Bluetooth 强制要求 HTTPS）：

1. **GitHub Pages 免配置部署（推荐）**：不用注册任何第三方平台、不用配任何 Secret，直接依托本仓库自带的 `.github/workflows/pages.yml` 自动构建发布。
2. **私有仓库 + Netlify 自动构建部署**：见后文。

---

## 零、GitHub Pages 免配置部署（推荐）

```
GitHub (main)  ──push──▶  GitHub Actions (test + build)  ──▶  https://<用户名>.github.io/<仓库名>/
```

本工程已做子路径适配（`vite.config.ts` 使用 `base: './'`，`manifest.webmanifest`、`sw.js` 与图标全部采用相对路径），可直接跑在 `/NinebotDebug-web/` 子路径下。

1. 首次部署前在 GitHub 仓库进入 **Settings → Pages → Build and deployment**，将 **Source** 选为 **GitHub Actions**（只需选一次，永久生效；无需配置任何第三方账号或 Secret）。
2. 推送代码到 `main` 分支（或到仓库 **Actions → Deploy to GitHub Pages** 点 **Run workflow**）。
3. 等待大约 1 分钟构建完成，打开生成的 `https://<用户名>.github.io/<仓库名>/` 即可在手机 Chrome / iOS Bluefy 上直接连接蓝牙使用。

---

## 一、创建私有仓库并推送（Netlify 方案）

### 方式 A：命令行（推荐）

需要本机装 [GitHub CLI](https://cli.github.com/)：`winget install --id GitHub.cli`

```powershell
cd C:\DSH工作区\九号项目\work\web\nb-app

# 首次登录（浏览器授权）
gh auth login

# 建私有仓库 + 推代码 + 设 upstream
gh repo create NinebotDebug-web --private --source=. --remote=origin --push
```

### 方式 B：用本仓库自带脚本（只依赖 git + token）

```powershell
cd C:\DSH工作区\九号项目\work\web\nb-app
$env:GITHUB_TOKEN = "ghp_xxxxxxxx"     # 只需一次，做完这个终端关掉即可
.\scripts\publish-github.ps1
```

脚本会：取账号 → 建私有仓库 → 配 remote → 首次提交 → 推送 → 把带 token 的 remote 换回普通地址。

### 方式 C：网页手动

1. github.com → New repository → 名称 `NinebotDebug-web` → **Private** → 不勾 README
2. 本地执行：

```powershell
cd C:\DSH工作区\九号项目\work\web\nb-app
git init -b main
git add -A
git commit -m "chore: 初始化 NinebotDebug-web"
git remote add origin https://github.com/<你的账号>/NinebotDebug-web.git
git push -u origin main
```

---

## 二、Netlify 自动部署

### 1. 连接仓库

Netlify → **Add new site → Import an existing project → GitHub** → 授权并选择
`NinebotDebug-web`。

（私有仓库首次连接需要在 GitHub 里给 Netlify App 授权该仓库。）

### 2. 构建设置

`netlify.toml` 已经写好，Netlify 会自动读取，**不用手动填**：

| 项 | 值 |
|---|---|
| Build command | `pnpm build`（含 `vue-tsc` 类型检查） |
| Publish directory | `dist` |
| Node | 22 |
| pnpm | 8.7.0（因为有 `pnpm-lock.yaml`） |

点 **Deploy site** 即可，首次构建约 1–2 分钟。

### 3. 之后每次 push 到 `main`

Netlify 自动重新构建发布；PR 会生成 Deploy Preview。

---

## 三、可选：让 GitHub Actions 也部署（不想用 Netlify Git 集成时）

仓库里已带 `.github/workflows/netlify.yml`：没配 secret 时只做构建校验，配了就额外跑 CLI 部署。

在 **Settings → Secrets and variables → Actions** 添加：

| Secret | 取值位置 |
|---|---|
| `NETLIFY_AUTH_TOKEN` | Netlify → User settings → Applications → Personal access tokens |
| `NETLIFY_SITE_ID` | Netlify → Site configuration → Site information → API ID |

---

## 四、注意事项

- **HTTPS 自动**：Netlify 域名默认 HTTPS，`navigator.bluetooth` 可直接用（这是 Web Bluetooth 的硬性要求）。
- **不要提交 `dist/`**：已在 `.gitignore` 里排除，构建在云端做。
- **没有任何密钥写进代码**：本工程纯前端，BLE 通信全在浏览器本地完成。
- **Android Chrome 可用**；iOS 需 Bluefy（页面内已有引导和 App Store 链接）。
- 自定义域名：Netlify → Domain management → Add domain，DNS 加 CNAME 指到 `<site>.netlify.app`。
