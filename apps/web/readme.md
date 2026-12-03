
# MaMage_Web

一个基于 React + Webpack 的全媒体内容管理前端，包含项目图库、图片管理、文本内容编辑和视频剪辑工作台，统一配合生产后端 `/api` 使用。

> 2026-07-26 生产整合版新增视频剪辑、生产项目多选、AI 自动粗剪、时间线编辑、自动保存和 FFmpeg 导出。完整内容见 [更新说明](./RELEASE_NOTES.md)。

## 快速开始

> 目标：10 分钟内在本地看到页面并能请求到后端接口。

### 1）安装（前端）

```powershell
npm install
```

### 2）启动后端（必需：否则前端请求 `/api/*` 会失败）

本仓库带了一个示例后端在 `backend/`（Express + MySQL），脚本来自 `backend/package.json`。

```powershell
cd backend
npm install
npm run dev
```

默认后端监听 `PORT=3000`（见 `backend/server.js`）。

### 3）启动前端（Webpack Dev Server）

根目录脚本来自根 `package.json`：

```powershell
# 推荐：把前端端口改到 5173（避免和后端 3000 冲突）
$env:WEBPACK_DEV_SERVER_PORT='5173'

# 关键：把前端代理指向后端（后端默认 3000；webpack 默认会代理到 8000）
$env:MAMAGE_BACKEND_URL='http://localhost:3000'

npm run start
```

### 4）访问地址

- 前端：`http://localhost:5173/`（如果你没改端口，默认是 3000）
- 后端：`http://localhost:3000/ping` 返回 `pong` 代表后端已启动

---

## 环境要求

### Node / 包管理器

- 建议 Node `18+`（依据不足：仓库未提供 `.nvmrc` / `engines`；但 `package-lock.json` 为 `lockfileVersion: 3`，通常对应较新的 npm/Node 版本）。
- 包管理器：`npm`（仓库包含 `package-lock.json`）。

### 后端依赖

- 你需要一个 MySQL 实例（示例后端使用 `knex` + `mysql2`）。
- 后端环境变量需要配置（见下方“配置说明”）。

---

### 环境变量（前端开发服务器 / Webpack）

> 这些变量在启动 `npm run start` 前通过 PowerShell 设置。

| 变量名 | 作用 | 示例值 | 常见坑 |
|---|---|---:|---|
| `WEBPACK_DEV_SERVER_PORT` | 前端 dev server 端口 | `5173` | 不设置时默认 `3000`，容易和后端示例端口冲突 |
| `PORT` | 也会影响 dev server 端口（同上） | `5173` | 和很多后端/工具都叫 PORT，混用时容易误配置 |
| `MAMAGE_BACKEND_URL` | Webpack devServer 代理 `/api` 的目标后端 | `http://localhost:3000` | **不设置时默认 `http://localhost:8000`**，会导致接口全 404/ECONNREFUSED |

示例（Windows PowerShell）：

```powershell
$env:WEBPACK_DEV_SERVER_PORT='5173'
$env:MAMAGE_BACKEND_URL='http://localhost:3000'
npm run start
```

修改环境变量后需要**重启** `npm run start` 才会生效。

### 运行时变量（浏览器 window.*）

> 主要给“部署后前端静态文件不在同域”时用。可以在浏览器控制台临时设置验证。

| 变量名 | 作用 | 示例值 | 常见坑 |
|---|---|---:|---|
| `window.__MAMAGE_API_BASE__` | 覆盖 API 基址（影响 `src/services/request.js` 和部分 service） | `https://api.example.com` | 设置后需要刷新页面；本地开发推荐留空，走相对路径配合代理 |
| `window.__MAMAGE_LOG_REQUESTS` | 记录最近 200 条写请求的时间、方法、接口类别、状态与耗时（`window.__MAMAGE_POST_LOGS`） | `true` | 诊断时开启，退出账号后清空 |

### 环境变量（后端示例 backend/）

> 后端通过 `process.env` 读取；示例写在 `backend/README.md`。

| 变量名 | 作用 | 示例值 | 常见坑 |
|---|---|---:|---|
| `PORT` | 后端端口 | `3000` | 与前端 dev server 端口冲突 |
| `DEV_FRONTEND_ORIGIN` | 允许跨域的前端 Origin（CORS） | `http://localhost:5173` | 如果前端端口改了，这里也要改，否则登录/请求可能被浏览器拦截 |
| `DB_HOST` | MySQL 地址 | `127.0.0.1` | Docker/远程 MySQL 时别写错内网地址 |
| `DB_PORT` | MySQL 端口 | `3306` | 云 MySQL 可能不是 3306 |
| `DB_USER` | MySQL 用户 | `root` | 权限不足会导致启动报错 |
| `DB_PASSWORD` | MySQL 密码 | `your_mysql_password` | 空密码/特殊字符需要正确引用 |
| `DB_NAME` | 数据库名 | `mamage` | 库不存在会连接失败 |
| `JWT_SECRET` | JWT 签名密钥 | `please-change-this...` | 生产环境务必更换；变更后旧 token 全部失效 |

---

## 常用命令

> 只列出仓库 `package.json` 里真实存在的 scripts。

### 前端（根目录）

- 开发（dev）：

```powershell
npm run start
```

- 构建（build）：

```powershell
npm run build
```

- 预览（preview）：未提供脚本（⚠️ 待补充）
- 代码检查（lint）：未提供脚本（⚠️ 待补充）
- 测试（test）：未提供脚本（⚠️ 待补充）

### 后端示例（backend/）

- 开发（dev，自动重启）：

```powershell
npm run dev
```

- 运行（start）：

```powershell
npm run start
```

---

## 目录结构（关键目录）

- `public/`：HTML 模板入口（`public/index.html`）。
- `src/`：前端源码（页面、组件、服务封装都在这里）。
- `src/services/`：所有 API 请求与业务 service（如 `authService.js`、`projectService.js`、`photoService.js`、`request.js`）。
- `src/components/`：可复用组件（如权限组件 `IfCan.jsx`、`PermButton.jsx`）。
- `backend/`：示例后端（Express + MySQL），仅包含用户相关路由示例（`/api/users/*`）。
- `dist/`：前端构建产物（`npm run build` 输出）。
- `webpack.config.js`：前端构建与开发服务器配置（端口、proxy 等）。
- `vite.config.js`：Vite 配置示例（当前未被 scripts 使用）。

---

## 开发约定

### 1）页面与组件怎么放

- 页面级组件：直接放在 `src/` 下（例如 `ProjectDetail.jsx`、`TransferStation.jsx`、`AuthPage.jsx`）。
- 复用组件：放在 `src/components/`（例如权限相关组件）。
- 样式：同名 `.css` 文件紧挨组件（例如 `ProjectDetail.css`、`AuthPage.css`）。

### 2）API 请求写在哪里

- 统一请求封装：`src/services/request.js`（基于 `fetch`，自动注入 `Authorization`）。
- 业务 API：按领域拆分到 `src/services/*Service.js`：
  - `authService.js`：登录/注册/获取当前用户（token 存在 `localStorage['mamage_jwt_token']`）。
  - `projectService.js`：项目列表/详情/创建/更新/删除。
  - `photoService.js`：图片上传/删除/打包等（以实际文件为准）。

建议新增接口时：
1) 先在对应 `*Service.js` 里加函数；2) 页面里只调用 service，不要到处散写 `fetch`。

### 3）路由与页面跳转（本项目不是 react-router）

- 本项目目前用 `window.history.pushState` + `window.location.pathname/search` 自己管理“伪路由”。
- 常见路径：
  - `/`：项目列表
  - `/?projectId=xxx`：项目详情（通过 query 参数）
  - `/scenery`：风景页
  - `/function/ai-writer`：AI 文案页

这意味着：
- 生产部署如果启用了“前端路由刷新”，需要后端/网关把所有路径都回退到 `index.html`（见 FAQ）。

### 4）权限与鉴权

- 启动时会调用 `GET /api/users/me` 拉取用户信息与 `permissions` 列表。
- 权限缓存：`src/permissionStore.js`（内存 Set）。
- 权限组件：
  - `src/components/IfCan.jsx`：没有权限就不渲染。
  - `src/components/PermButton.jsx`：没有权限按钮置灰（不隐藏）。

### 5）中转站（Transfer Station）约定

- 全局存储：`src/services/transferStore.js`，使用 `localStorage['photo-transfer-selection:<用户 ID>']` 持久化（最多 1000 项，退出账号时清空）。
- 相册和中转站通过当前会话的 `stationSelectionRef` 读取勾选项。批量拖入和点击“存入”共用素材格式，一批只写入一次浏览器存储。

---

## 部署说明

本项目未提供官方部署脚本（没有 Docker / Nginx / PM2 配置）。按“静态站点 + 反向代理 API”方式部署即可：

1) 本地构建：运行根目录脚本 `npm run build`，产物在 `dist/`。
2) 部署静态资源：把 `dist/` 放到任意静态托管（Nginx、OSS、CDN、静态站点服务等）。
3) 配置后端转发：确保前端请求 `/api/*` 能被转发到真实后端（推荐由 Nginx/网关做反代）。
4) 如果前端与后端不同域：
   - 方案 A：网关把前端与后端放同域（最省心）。
   - 方案 B：在页面里设置 `window.__MAMAGE_API_BASE__ = 'https://api.example.com'`，同时后端正确配置 CORS。

---

## 常见问题 FAQ

1）打开页面但项目列表一直加载/报错

- 现象：Network 里 `/api/projects/list` 失败，可能是 `ECONNREFUSED` 或 404。
- 原因：前端 dev server 只代理 `/api`，默认目标是 `http://localhost:8000`。
- 解决：启动前端前设置 `$env:MAMAGE_BACKEND_URL='http://localhost:3000'`（或让你的后端真的跑在 8000）。

2）前端启动失败：端口被占用

- 现象：提示 3000 已被占用。
- 原因：示例后端默认也是 3000。
- 解决：把前端换端口：`$env:WEBPACK_DEV_SERVER_PORT='5173'` 后再 `npm run start`。

3）登录后立刻变成未登录 / 一直 401

- 现象：`/api/users/me` 返回 401，前端会自动清除 `localStorage['mamage_jwt_token']`。
- 排查：
  - 后端 `JWT_SECRET` 是否变更导致 token 失效。
  - 代理是否指向了“另一个环境”的后端（比如把 `/api` 代理到了错误地址）。

4）“复制（富文本）”失败或粘贴后没有图片

- 现象：复制按钮报错、或粘贴到富文本编辑器只有文字没有图。
- 原因：浏览器剪贴板写入 `text/html` 受限制（通常需要 `https` 或 `localhost`），也可能是图片 URL 无法访问。
- 解决：
  - 本地开发请用 `localhost` 访问。
  - 确保图片链接能在浏览器直接打开；必要时设置 `window.__MAMAGE_API_BASE__` 指向可访问的后端域名。

5）图片能看到缩略图，但下载/打包失败

- 现象：点击“打包”后端 500 或返回非 zip。
- 原因：后端未实现或未按前端约定实现 `/api/photos/zip`（中转站会 POST `{ photoIds, zipName }` 并期待返回二进制 zip + `Content-Disposition`）。
- 解决：对照前端实现 `src/TransferStation.jsx` 补齐后端接口。

6）部署后刷新某些路径变 404（例如 `/scenery`）

- 原因：本项目使用 History API 做“伪路由”，刷新会让服务器去找真实路径。
- 解决：在 Nginx/网关配置“所有未知路径回退到 `index.html`”。

---

## 贡献方式

- 贡献：欢迎直接提 PR。建议在提交里说明：改动点、影响范围、如何验证（截图/接口返回）。
