# 开发与验证

## 目录

- `apps/web`：React 前端及 UI 原型。
- `apps/server`：Node.js API、后台任务、人脸与视频分析。
- `scripts`：统一测试、发布、线上只读检查与代码回退。
- [部署与回退](deployment.md)：部署约定与迁移说明。

前后端独立安装依赖、构建和运行。

## 本地开发

在 macOS 或 Linux 上准备 Node.js 22.22 以上、Python 3 和 PATH 中的 MySQL 8 或更新版本的 `mysqld`。文章配图比对还需要 `python3` 能导入 `cv2` 和 `numpy`。使用干净的开发检出目录，保留 `apps/server/.env.example`，不要把线上 `.env` 放入工作区。

在仓库根目录执行以下命令。首次安装或锁文件更新后才需要 `setup`。

```bash
npm run setup
npm run dev
```

打开 [本机图库](http://127.0.0.1:5188/)，浏览器标题带有“本地开发”，开发账号自动登录。前端使用项目原有的 Vite 和 React 入口，支持热更新。API 在 [8000 端口](http://127.0.0.1:8000/api/health/ready)运行，后端变更后重启。两个服务都只监听本机。在原终端按 Ctrl+C，或从启动它的同一工作树运行 `npm run dev:stop`，可一起停止三个进程。

- 没有副本时会初始化空白空间。普通启动只读本机文件，按仓库的 SQL 和迁移初始化独立 MySQL，通过 Unix 套接字连接，不使用系统 3306 服务。
- 首次建库中断后，可重跑原启动命令。空库或只包含已确认的初始化对象时，启动会补齐缺失的基础表和权限种子。发现残缺库含业务数据或无法确认的结构时会停止并保留数据。先备份原库，再切换健康副本或恢复到另一独立开发库，勿对原库重放建表 SQL。
- 每个副本首次启动只导入一次。相册、目录、标签等编辑保存在该副本的开发库，新上传的文件另存到同版本的本机目录。服务重启保留改动。编辑和删除不会改动原始快照。
- `npm run dev:preview` 与 `npm run dev` 等效。`npm run dev:api` 仅启动独立 MySQL 和 API。无需配置生产密码、对象存储或单点登录。外部服务和生产定时任务默认关闭。
- 开发 API 启动时及之后每 5 分钟检查一次已关联的文章，使用副本里已存档的配图和相册缩略图预先比对，跳过未变更的相册。匹配结果只存入本机开发库。受限相册或只能查看本人照片的请求按实际可见范围单独比对。
- `npm run test:dev` 检查副本切换、导入失败、文件写入隔离和本机登录。测试也收录在 `npm test`，无需连接校内网络。

### 按需刷新生产数据副本

只在需要最新数据时同步。需要已获授权的学校 SSH 访问、已核验的主机记录及所选工作空间的管理权限。用自己的用户 ID 和工作空间 ID 替换下方参数。可选的 `--album` 保留该相册较清晰的预览图，配合 `--article` 在开发库内建立案例关联。文章 ID 来自同工作空间已采集的公众号文章。

```bash
npm run dev:sync -- --user="$USER_ID" --unit="$UNIT_ID" --album="$PROJECT_ID" --article="$ARTICLE_ID"
npm run dev:stop
npm run dev
```

同步通过 SSH 在现有 API 容器里开启只读事务，读取所选空间自有且未限制给个人的相册、目录、环节、照片记录和标签。事务结束后分批读取缩略图，目标相册最长边 800 像素，其余 400 像素。指定推文时保留清理后的正文、配图顺序和图注，从微信图片域名缓存配图。关联只在本机生成。

本地显示和下载使用预览图。视频只保留记录和已有封面。原片、视频文件、真实账号、登录凭据、人脸库、分享密钥和跨空间共享均不导入。摄影者统一映射为本地开发账号。测试原片下载或视频播放时可在本机上传样片。

### 单独复用已授权的人脸记录

普通同步不含人脸库。要验证相册预览、人物详情及姓名检索，先启动指定开发副本，确认本地开发账号只有人脸检索权限，再用自己有该空间管理权限和人脸检索权限的生产账号执行以下命令。`SNAPSHOT_ID` 取启动时显示的 17 位编号。

```bash
npm run dev:sync:faces -- --snapshot="$SNAPSHOT_ID" --user="$USER_ID" --unit="$UNIT_ID"
```

命令通过已验证的 SSH 连接在生产库开启只读事务。只同步两端照片 ID、所属相册、创建时间均一致的本空间照片，排除个人受限相册和跨空间共享。导入字段包括人脸位置、状态、人物编号和姓名、可见范围内的封面引用及已有的人工确认类型。没有姓名的框仍保持匿名，自动匹配不会升级为人工确认。不传输人脸向量、联系方式、原图或操作人信息。

结果仅写入该副本的独立 MySQL。同步完成后刷新浏览器即可，平时查看和搜索不连接生产环境。需要更新时重新执行同一命令。若权限检查失败、传输中断或检测到其他本地人物数据，导入中止。新建副本需单独同步。使用结束或权限变化时应清理不再有权保存的副本。

副本存放在当前用户的私有目录 `~/.local/share/mamage/development/`。其中 `snapshots` 保存导入数据，`local` 保存各版本新增文件，`mysql` 存放独立数据库，`current` 记录当前编号。同步需要至少 3 GiB 可用空间，成功后才切换编号。旧版本保留在本机，刷新不会迁移本机编辑。含真实图片的目录应留在授权设备上。

```bash
ls ~/.local/share/mamage/development/snapshots
npm run dev -- --snapshot="$SNAPSHOT_ID"
# 或单独进入空白开发库
npm run dev -- --snapshot=empty
```

同一用户的工作树共享控制套接字、MySQL 和端口，一次只能运行一个实例。新版 `dev:stop` 核对运行会话所属工作树，拒绝停止其他工作树。遇到旧版时，通过本机 `lsof` 核验套接字进程和工作目录后仍可使用同一命令。无法核验时，在原启动终端按 Ctrl+C。用当前检出的命令管理新版会话，旧脚本的无归属停止请求已停用。

如果旧版会话无法报告快照编号，从原启动命令或日志确认编号，再重启同一副本。显式传 `--snapshot` 时不会更新默认指针，因此 `current` 不能作为运行版本的证明。以后先在本机副本复现问题、修改、验证，再按下方流程另行发布。

### 在开发副本核对推文推荐

在当前开发副本运行时，把获准使用的公众号检索结果整理为只含公开文章字段的 JSON。不要包含请求头、令牌、登录信息或带会话参数的链接。文件放在仓库外的私有目录。

```json
{
  "batches": [{
    "feed": { "kind": "wechat", "keyword": "星海计算大会" },
    "items": [{
      "title": "星海计算大会开幕",
      "post_url": "https://mp.weixin.qq.com/s/example",
      "published_at": "2026-10-17T10:00:00+08:00",
      "content_text": "10月17日，星海计算大会开幕。"
    }]
  }]
}
```

在仓库根目录运行导入命令。默认导入正在运行的开发副本。若要核对指定副本，可传 `--snapshot`，编号必须与运行中的副本一致。

```sh
node scripts/development/intel.cjs /absolute/path/to/cleaned.json
# 也可以校验正在运行的副本编号
node scripts/development/intel.cjs --snapshot="$SNAPSHOT_ID" /absolute/path/to/cleaned.json
```

导入后重启同一副本，再进入相册的「功能 → 活动资料」。若启动时指定了编号，重启时继续使用该编号。

```sh
npm run dev:stop
npm run dev -- --snapshot="$SNAPSHOT_ID"
```

导入器核对运行中的非空开发副本、独立 MySQL 进程和数据库。服务未运行、副本不匹配或无法核验时，导入会退出。导入在本机工作空间 `1:1` 复用公众号字段校验、按链接去重和推荐缓存失效逻辑。通过条数包括重复导入的条目。订阅清单保存在该副本的 `intel-feeds.json`，重启后仍可核对。导入不会开启联网采集、调整订阅进度或替管理员作出关联决定。

### 核对公开转载的配图

在仓库外准备单篇报道的 JSON 文件，填入人工核实过的标题、发布日期和链接。搜狐转载用 `illustrationUrls` 按原文顺序填写公开配图的 HTTPS 地址，最多 60 张。以下地址仅示意格式。

```json
{
  "title": "现场报道标题",
  "publishedAt": "2026-07-15",
  "url": "https://www.sohu.com/a/1111111111_222222222",
  "summary": "已核实的活动信息",
  "illustrationUrls": ["https://q2.itc.cn/q_70/images03/20260715/0123456789abcdef0123456789abcdef.jpeg"]
}
```

公众号文章改用原文链接，增加 `publisher` 填写公众号全名，去掉 `illustrationUrls`。命令会核对标题、账号名和北京时间的发布日期。默认保留正文图文顺序。需要去掉模板装饰图时，可选填 `"imageNumbers": [2, 3, 5]`，按原网页 `#js_content img` 从 1 开始编号选取配图。正文与配图只在本机缓存，不会回写情报引擎。

```bash
npm run dev:report -- "$HOME/Downloads/report.json"
npm run dev:stop
npm run dev
```

导入命令核对公开报道标题与配图清单，按原文顺序缓存正文和配图到默认开发副本对应的 `local/<编号>/reports`，不改动同步快照。开发服务离线读取缓存。重复导入同一报道会更新清单，下载失败则保留旧版本。打开相册的「相关文章 → 查找报道」，核对推荐及场次后再确认关联。点击卡片标题在本机阅读，右上角箭头打开原文。

独立开发副本不继承外部检索凭据。测试[全网检索](activity-assets.md#按活动搜索公开网页)可在本地服务运行期间执行以下命令。测试使用模拟的 DeepSeek 响应和独立临时库，不会修改开发快照或访问生产。

```bash
MAMAGE_ACTIVITY_TEST_SOCKET="$HOME/.local/share/mamage/development/db.sock" npm --prefix apps/server run test:activity-assets
```

服务端可选配置 `ACTIVITY_REPORTS_FILE`，默认关闭。指向服务进程可读、仅管理员可写的绝对路径。启动时读取按工作空间分组的 JSON，例如 `{"10:20":[…]}`，每项为上面格式的对象，单个空间至多 100 篇，整个文件不超过 2 MiB。只为对应空间已关联的链接提供配图。清单不包含登录凭据，不随代码发布。

## 验证与发布

安装依赖后，根目录 `npm test` 运行开发、API、前端审计和发布脚本回归。前端审计保留登录、上传、导航和媒体下载等单测，无需安装 Chromium。`bash scripts/ci.sh` 还会运行工程门禁和前端构建。

Vite 代理和热更新的浏览器回归由 GitHub Actions 显式运行。需要在本机复现时，从仓库根目录执行以下命令。测试使用自己的回环端口和模拟 API。

```bash
export PLAYWRIGHT_BROWSERS_PATH="$PWD/.local/playwright"
(cd apps/server && npx playwright install chromium)
npm --prefix apps/web run test:dev-server
```

```bash
bash scripts/ci.sh
npm run test:workspace:isolated
git add <本次修改的文件>
git commit -m "说明本次修改"
npm run deploy
```

发布只接受 `main` 上已提交、工作区干净的版本。它推送 GitHub 和 Gitee，在学校服务器构建并测试容器，备份数据库后切换 Kubernetes 服务，再检查相册、文件夹与图片请求。失败保留健康过渡实例并停止发布，不自动回退数据库或跨权限迁移回退旧代码。

隔离数据库测试使用本机 `mysqld`（可用 `MAMAGE_TEST_MYSQLD` 指定二进制），或通过 `-- --docker` 启动与 CI 相同的临时容器。Docker 模式接受本机 Unix socket 和 Windows 本机命名管道，支持使用这些端点的 Docker Desktop、rootless 和 Colima context。按 `DOCKER_CONTEXT`、`DOCKER_HOST`、当前 context 的优先级解析端点。测试需要不含 `apps/server/.env` 的检出目录。门禁范围和更新命令见[工程约定](engineering-standards.md)。

同步维护 `liwenyu2002/mamage` 与校内 `Levy/MaMage`。旧的 `mamage-web` 与 `mamage-server` 仓库保留作迁移前的历史参考，旧发布任务已停用。

`npm run test:k8s` 验证 Helm 配置与备份隔离；`node apps/web/scripts/test-project-hardening-browser.cjs` 验证运行状态和新闻稿局部改写的刷新恢复、明确采用与并发编辑保护。人工标注评测与确定性算法回归分开记录，不将合成测试通过率当作真实检索准确率。

密码、令牌、生产 `.env`、模型、运行数据、备份和禁止推送的接口文档均不进入仓库。
