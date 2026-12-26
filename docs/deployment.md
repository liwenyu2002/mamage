# 学校 Kubernetes 发布

网站与 MySQL 运行在 `ubuntu@10.1.131.37` 的 K3s，namespace `mamage`，Helm release `school`。网站入口为 `http://10.1.131.37/`。图片、人脸和视频视觉分析使用校内 Hub；不恢复 Mac Mini 网关或本地模型，声音转写保持关闭。

## 发布源

`main` 同时推送到 GitHub `liwenyu2002/mamage` 与校内 Gitee `Levy/MaMage`。发布仅接受干净工作区的完整提交，导出同一份源码到服务器不可变目录 `~/mamage-releases/<提交>-<时间戳>`，不从临时工作目录发布。

根目录 `npm run deploy` 是当前入口。`scripts/deploy-remote.cjs` 是历史 Mac 流程，不再使用。通用集群安装与存储要求见 [Kubernetes 部署](kubernetes.md)。

## 开发和发布

开发分支从最新的 `origin/main` 建立。开发与发布使用同一个提交历史，验收后在干净的 `main` 上执行 `git merge --ff-only <开发分支>`。如果不能快进，先在开发分支合入主线，解决冲突后重新测试。不要在名为 `.local` 的目录里启动 Vite，开发服务器会拒绝加载该路径下的文件。

- `npm run dev` 和 `npm run dev:preview` 启动本机前端、API 和独立 MySQL。开发改动只保存在本机。
- 需要真实数据时按[开发说明](development.md)显式执行 `npm run dev:sync`。同步只读，重启后使用新副本，发布流程不读取开发副本。
- `npm run test:workspace:isolated` 使用临时 MySQL。CI 同时运行 API、前端、浏览器、部署脚本及 Helm 测试。
- `npm run release:preflight` 只检查生产机的锁、空间、部署状态和固定基础镜像。
- `npm run deploy` 从干净主线发布整个版本。需要 Git、可访问仓库及 Actions 的 gh、SSH 和 Node.js。已推送两端时可用 `-- --skip-push`，仍会检查远端和 CI。`-- --verify-only` 只验证已推送的版本与构建产物。

## 更新流程

1. 推送前预检学校机器，预留 12 GiB 和 64 MiB 暂存空间。两端主线都要与同一提交一致。
2. 只接受这个提交由 main 推送触发、最终成功的 GitHub Verify 工作流。CI 将浏览器测试使用的前端产物保存 14 天。下载后检查 SHA256，再核对两端主线与服务器。产物过期时重新运行对应提交的工作流。
3. 从同一提交导出源代码，上传经过验证的前端包并在服务器复核摘要。取得发布锁后再次检查 12 GiB 下限和数据库迁移账本。完整构建 API 和 Web 镜像，生产机保留本机 CPU、原生依赖和 Nginx 验证，前端不再二次编译。
4. 镜像均已通过检查并导入后，保存切换前的完整数据库快照，校验 gzip，记录媒体数量、目录状态和授权。构建失败不会新增数据库快照。
5. 通过健康过渡 Pod 逐个更新 API 和前端。核对数据库 Pod、受保护记录、健康接口和线上首页。回执写入提交、镜像摘要、CI 运行编号与前端摘要，原子替换当前版本指针。
6. 保持发布锁，执行学校环境的回收检查。回收失败会告警，已经健康上线的版本继续运行。检查告警和保留清单后可单独重试。

学校机器默认固定已经通过原生兼容验证的基础镜像 ID。更换镜像时使用 `MAMAGE_COMPAT_BASE_IMAGE`、`MAMAGE_WEB_BASE_IMAGE` 指定完整摘要并先验证运行时。Sharp 版本变化需要重新做兼容构建。其他集群可通过 `MAMAGE_DEPLOY_HOST`、`MAMAGE_NAMESPACE`、`MAMAGE_RELEASE` 指定，自动回收只针对学校。私有 Helm 覆盖文件由 `MAMAGE_HELM_VALUES` 传入，不入库。

## 学校生产机的回收边界

- `npm run release:plan` 列出候选文件和预计释放的快照字节数。`npm run release:retain` 在独占锁内重新验证并执行。保留当前版本和上一个不同提交的已验证版本，校验本地备份和对应镜像。解密校验最近 36 小时内的对象存储备份后才能回收历史快照。
- 只处理与成功回执完全匹配的旧版 `database-before.sql.gz` 和带有相同提交及摘要的 Docker 发布标签。保护运行中镜像、兼容基础镜像、异常目录、无回执目录、带 `.keep` 的人工保留项和迁移备份。未处理事故由维护人员核实后单独处理。发布回执、审计记录及配置保留在受限目录。K3s 自有镜像由集群管理。
- 只对标识为 MaMage 的可回收私有构建层设置 2 GiB 软预算，超出按旧到新逐项处理。无法归属的缓存、共享层和卷不参与。
- `npm run release:restore-test` 在独占锁下用临时容器执行完整恢复演练。至少留出 18 GiB。解密和校验后，由只挂临时卷的 MySQL 容器经本地套接字导入，输出表和关键记录数量，退出后销毁临时 Pod。不会向生产数据库写入。

## 失败与回退

详细日志、导出数据与回执在 `~/mamage-deploy/releases/`，权限仅限部署账号。当前成功版本记录在 `~/mamage-deploy/current-kubernetes-release.json`。

构建失败不更新在线服务；切换失败保留健康过渡 Pod并记录待处理事项，不自动恢复数据库。先核对 EndpointSlice、Pod 和日志，再对兼容现有 schema 的已验证镜像做代码回退。不得跨越人物维护权限迁移，恢复忽略 `can_manage` 的旧 API。不要删除仍在运行的发布锁或过渡 Pod。

## 加密备份

Chart 的 `backup.enabled` 启用每日 02:35（Asia/Shanghai）CronJob；禁止重叠运行，最长 30 分钟。MySQL 单事务导出与运行配置使用 AES-256-GCM 流式加密后写入独立对象前缀，并完整回读校验 SHA256 和体积，成功才写入运行状态。

加密密钥必须位于单独的 Secret，并在另一台设备离线保管；不要仅备份密文却遗失密钥。运行 Secret 与 ConfigMap 均包含在加密包内。原始照片、视频仍在对象存储，不复制到应用服务器；对象版本保护与存储平台的独立备份负责原件恢复。版本保护不能替代异地备份。

`scripts/configure_storage_protection.js` 默认只读，`--apply` 才开启版本保护及规则：原件仅清理 7 天未完成的分片，不到期删除完整原件；加密备份保留 35 天并清理旧版本。规则保留其他所有者的配置。

恢复先用 `scripts/backup.js extract --input <密文> --output <新私有目录> --key-file <私钥文件>` 校验认证标签与文件摘要，再手动恢复到全新的隔离数据库。该工具不运行 SQL、不覆盖现有目录。演练应核对所有表的数量、文件夹摘要与授权，不直接对生产库测试恢复。

## 学校接入

面向用户的网站 HTTPS 与钉钉必须使用学校域名、受信证书及学校应用凭证。配置示例在 `deploy/helm/values.school-https.example.yaml`。`npm --prefix apps/server run integrations:check` 检查配置及 HTTPS 可达性。资料不齐时保持禁用，不使用个人域名或要求用户安装自签名证书。

PhotoStory 后端使用[独立的图库 HTTPS 入口](library-service-setup.md)，只在校内节点的 8443 端口为指定来源提供服务。其证书信任限于调用方客户端，不改变网站和登录回调地址。
