# MaMage Web

React 前端使用 Vite 开发、Webpack 构建，与 `apps/server` 共享 API 契约。

## 快速开始

在仓库根目录首次运行 `npm run setup`，然后用 `npm run dev` 启动完整环境。打开 [本机图库](http://127.0.0.1:5188/)。前端热更新，所有开发写入在本机完成。用 `npm run dev:stop` 停止。开发数据副本和依赖见[开发说明](../../docs/development.md)。

从仓库根目录运行 `npm run build` 构建前端，运行 `npm test` 验证前后端。需要单独验证前端时可运行 `npm --prefix apps/web run test:audit`。

### 运行时变量（浏览器 window.*）

> 主要给“部署后前端静态文件不在同域”时用。可以在浏览器控制台临时设置验证。

| 变量名 | 作用 | 示例值 | 常见坑 |
|---|---|---:|---|
| `window.__MAMAGE_API_BASE__` | 覆盖 API 基址（影响 `src/services/request.js` 和部分 service） | `https://api.example.com` | 设置后需要刷新页面；本地开发推荐留空，走相对路径配合代理 |
| `window.__MAMAGE_LOG_REQUESTS` | 记录最近 200 条写请求的时间、方法、接口类别、状态与耗时（`window.__MAMAGE_POST_LOGS`） | `true` | 诊断时开启，退出账号后清空 |

## 目录结构（关键目录）

- `public/`：HTML 模板入口（`public/index.html`）。
- `src/`：前端源码（页面、组件、服务封装都在这里）。
- `src/services/`：所有 API 请求与业务 service（如 `authService.js`、`projectService.js`、`photoService.js`、`request.js`）。
- `src/components/`：可复用组件（如权限组件 `IfCan.jsx`、`PermButton.jsx`）。
- `../server/` 提供 Express API 和 MySQL 迁移。
- `dist/`：前端构建产物（`npm run build` 输出）。
- `webpack.config.js` 用于生产构建。
- `vite.config.mjs` 配置开发服务器和 API 代理。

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

前后端按同一提交完整发布，参见[发布流程](../../docs/deployment.md)。

## 常见问题 FAQ

1）开发环境相册无法加载

- 确认使用 `http://127.0.0.1:5188/`，检查 [本机 API](http://127.0.0.1:8000/api/health/ready) 是否返回 ready。
- 若端口被上一次开发进程占用，先运行 `npm run dev:stop`。后端重启会轮换本地会话密钥，刷新浏览器即可重新登录。

2）“复制（富文本）”失败或粘贴后没有图片

- 现象：复制按钮报错、或粘贴到富文本编辑器只有文字没有图。
- 原因：浏览器剪贴板写入 `text/html` 受限制（通常需要 `https` 或 `localhost`），也可能是图片 URL 无法访问。
- 解决：
  - 本地开发请用 `127.0.0.1:5188` 访问。
  - 确保图片链接能在浏览器直接打开；必要时设置 `window.__MAMAGE_API_BASE__` 指向可访问的后端域名。

3）部署后刷新某些路径变 404（例如 `/scenery`）

- 原因：本项目使用 History API 做“伪路由”，刷新会让服务器去找真实路径。
- 解决：在 Nginx/网关配置“所有未知路径回退到 `index.html`”。

---

## 贡献方式

- 贡献：欢迎直接提 PR。建议在提交里说明：改动点、影响范围、如何验证（截图/接口返回）。
