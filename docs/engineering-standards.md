# MaMage 工程约定

借鉴 PhotoStory 的 `CLAUDE.md`「Layered Architecture」和测试结构：HTTP 层处理请求与响应，业务层定义规则和事务，数据层只提供有业务名字的查询。沿用 Express、MySQL 和 React；只有现有职责边界不够用时再增设模块。

## 代码与接口

- 路由负责输入校验、权限和 HTTP 错误。跨层的共享、保存、撤权流程按需要在既有业务模块编排；相关写入使用同一事务连接。不要因为文件较长就新增只转发参数的模块。
- 在 `apps/server/lib/queries` 新增具名操作，例如 `listReceivedShares`。调用方传组织、目标组、分页等业务参数，不传完整 SQL、排序字符串或占位符数组。数据层对外返回行、记录、创建的 ID、影响行数或无返回值，不转交驱动包。
- 新的私有资源读写必须检查组织及对象范围。权限回归至少覆盖允许的角色和一个不允许的角色；共享另外验证点名接收、撤权和仅看本人上传。不要用快照条数代替行为测试。
- [API 路由清单](api-auth-matrix.md)来自 `app.js` 实际挂载和受支持的静态注册形式。它列出显式 HTTP 方法和可识别守卫，不是权限证明。新增或改变路径时运行 `node scripts/gen-auth-matrix.mjs --write`；认证配置、处理器内部鉴权和资源权限分别用测试验证。
- 在前端用现有 `services/` 封装业务请求，组件根据服务结果渲染；加载图片字节等不等同于业务 API 调用。JS 与 TS 并存；新稳定契约可用 TS，不要求无关代码迁移。Hooks 在组件中无条件调用。
- 新环境变量更新校验、示例和运行文档。数据库迁移按 `YYYYMMDD_NNN_*.sql` 新增，已应用的文件不改写。提交信息使用 `type(scope): 说明`，本地可用 `git config core.hooksPath .githooks` 启用提交检查。

## 验证与发布

| 要验证的行为 | 命令或入口 |
| --- | --- |
| 开发机的 lint、类型、SQL、路由、离线回归和 Web 构建 | `bash scripts/ci.sh`。指定 `--skip-build` 时仍需另跑构建 |
| 服务端补充回归 | `bash scripts/ci.sh --server-regressions` |
| 数据库集成，含工作空间、共享、活动资料、授权、稿件队列与视频 | `npm run test:workspace:isolated -- --strict-opencv`。也可追加 `-- test_workspace_internal_share_route` 单独运行该组 |
| 兼容性验证 | CI 用 `node scripts/verify-workspace-db.cjs --docker --strict-opencv --mysql-version=8.4` 和 `9.6` 分别验证，使用独立账号 |
| 前端构建和体积上限 | `MAMAGE_CHECK_WEB_BUDGETS=1 npm run build`，只构建一次。浏览器矩阵下载并校验相同提交的产物 |
| 查看分组和检查遗漏 | `node apps/web/scripts/run-regression.cjs --list` 和 `--check`。加脚本时明确归入必跑组、线下检查或外部联调 |
| 浏览器验证 | `npm --prefix apps/web run test:regression -- navigation` 等。分组见下文，CI 跑全部必跑组 |
| 线上发布 | [部署与回退](deployment.md)中的 `npm run deploy`，从已提交 SHA 构建，验证镜像及在线服务并留回执 |

隔离数据库命令创建临时 MySQL 和随机测试账号，不使用环境中的数据库连接参数。它拒绝读取 `apps/server/.env`，有这个文件时在不含运行配置的检出目录执行。集成测试失败直接返回非零；默认离线测试与显式选择的外部模型或平台测试不能混报为“全量通过”。

SQL 检查统计路由中的直接查询及能静态识别的语句和片段，包含通过其他函数转发的字符串。用 `node scripts/audit-inline-sql.mjs --details` 查位置；[存量上限](../scripts/route-sql-baseline.json)按文件记录，只可随着清理下调。它不是 SQL 解析器，也不能代替权限或业务行为测试。

## 在本地复现浏览器回归

在仓库根目录安装依赖和项目指定的 Chromium。运行时与 CI 使用同一 Node 主版本和字体配置。默认从 `apps/web/dist` 读取产物。重放一个旧版本时，用该版本的脚本和构建产物一起验证，避免拿新版断言检查旧接口。

```sh
export PLAYWRIGHT_BROWSERS_PATH="$PWD/.local/playwright"
(cd apps/server && npx playwright install chromium)
MAMAGE_CHECK_WEB_BUDGETS=1 npm run build
node apps/web/scripts/run-regression.cjs --check
node apps/web/scripts/run-regression.cjs --matrix fixtures
node apps/web/scripts/run-regression.cjs --matrix dist
npm --prefix apps/web run test:regression -- article
npm --prefix apps/web run test:regression -- navigation
```

- `fixtures` 包括 Node 单测、隔离预览服务及组件交互测试。`dist` 直接验证编译后的界面，支持把 `MAMAGE_WEB_DIST` 设为另一个构建目录的绝对路径。
- 分组的 `chromium` 和 `ffmpeg` 标记描述额外依赖。运行会加载项目配置的夹具时，用没有 Web 环境文件的干净检出目录。不要把生产配置带入本地回归。
- 脚本超时、测试进程被终止、断言失败均返回非零。GitHub Actions 的 `verify` 汇总静态检查、制品、分组计划、两个前端矩阵和数据库矩阵，要求全部成功。先装依赖并取回制品，再在仅开回环网络的 Linux 命名空间中运行前端矩阵。
- 集成命令和浏览器用例的外部平台调用均使用本地替身。真实公众号、小红书、模型服务的联调需要另行记录。迁移、媒体处理和发布以[维护窗口流程](maintenance-release-preflight.md)及[发布说明](deployment.md)为准。

## 已验证的工程调整

- 真实 MySQL 发现共享详情 DAO 的入参与调用方不一致。改为在学院范围内读取记录，再按发送者、接收者及管理员权限授权。列表和分页依赖具名 DAO，不再从路由透传 SQL；计数与取照片使用同一可见范围。
- 学院列表须有查看权限，只查当前学院。注册仍核验用户输入的组织代码。
- 浏览器验收区分匿名读与登录后创建：公开分享修复了运行时残留的泛型，创建链接复用已有授权请求。用生产构建跑分享和导航回归，而不仅是类型检查。
- 账户页改密码保持原有的 `PUT` 契约，浏览器验收覆盖错误旧密码和一次成功更新。
- 移除平行的镜像发布脚本：它继承可变的 `:current`，且不走验证和回执。旧的 `test-all.sh` 只委托维护中的 API 离线套件并保留退出码，不再把带环境前置的脚本扫描伪装成完整验收。

路由层直接 SQL 的文件额度已归零。继续新增查询时在 DAO 里定义用途、授权范围、上限和稳定排序。大组件按状态归属拆分，保留相册浏览、任务重连、编辑中断和交付的行为回归。详见[工程与工作台复核](audits/2026-12-26-engineering.md)。
