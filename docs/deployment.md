# 学校 Kubernetes 发布

网站与 MySQL 运行在 `ubuntu@10.1.131.37` 的 K3s，namespace `mamage`，Helm release `school`。网站入口为 `http://10.1.131.37/`。图片、人脸和视频视觉分析使用校内 Hub；不恢复 Mac Mini 网关或本地模型，声音转写保持关闭。

## 发布源

`main` 同时推送到 GitHub `liwenyu2002/mamage` 与校内 Gitee `Levy/MaMage`。发布仅接受干净工作区的完整提交。服务器把该提交的源码和已验证 Web 产物解包到本次专属的 `~/mamage-releases/<提交>-<时间戳>-<随机值>/source`。私有覆盖文件放在同级目录的 `release-values.private.json`。

## 日常一键发布

在已配置双仓库、GitHub CLI、SSH 主机信任和 Node.js 22 的校内发布机上，从准备发布的分支执行。可先用第一条命令查看目标，日常发布只需第二条。

```bash
npm run release:preview
npm run release:prod
```

- 预览只读本地 Git。输出的 `commits` 是当前提交相对**本地主线**多出的提交数，不代表生产落后多少。预览不会联网或移动分支。
- 正式发布锁定当前分支的 HEAD，检查历史和双仓库地址，只快进干净的本地 `main`。自动找到现有主线工作区，若主线未检出则临时创建工作区。发布过程中不会切换开发分支、自动提交、暂存或强制推送。
- 开发目录有其他草稿时默认停止。要保留草稿并仅发布已经提交的内容，使用 `npm run release:prod -- --committed`。主线自身有未提交改动时仍然停止。学校目标固定为上面的服务器、命名空间和发布名。自定义环境沿用下方的手工入口。
- 快进后先检查 SSH、发布锁和服务是否可读，通过后仅推送尚未到达目标提交的仓库。脚本等待该提交的主线 Verify 成功，核对容器测试和 Web 产物，再自动处理共享目录、检查存储、上传、备份和切换。正常私有目录不会修改 ACL。脚本只在执行命令时发布，保存代码或提交不会自动更新生产。
- CI 验证后及上传前后都会复核双仓库的 `main`。读取 GitHub 分支遇到临时网络故障时，脚本可通过 GitHub API 再读同一仓库的 `refs/heads/main`。Gitee 单独核对。读取失败最多重试两次，分支不一致立即停止。推送和生产切换不会自动重放。
- 结束时查看最后一行 JSON。`deployed` 表示发布及回执复核完成。`current` 表示新版回执、CI、基础镜像、配置版本、实际 API/Web 镜像、端点和就绪检查均吻合，已省略上传、构建和切换。两种结果都要求从网站入口读取的首页及其引用的每个启动脚本、样式表与 CI 文件逐一匹配。旧版回执和私有 Helm 覆盖不会命中此优化。各阶段耗时记录在 `seconds` 中。

### 只读查看线上状态

在仓库中运行 `npm run release:status`，可经下方配置的 Mac mini 访问校内服务器。它只建立一次 SSH 连接，不推送代码、开发布窗口或启动检索。

- 输出线上配置的提交、API 与 Web 就绪副本、首页和就绪检查。还会核对被查询 API 实例的运行版本，并通过只读事务汇总报道归档、补图冷却和近 24 小时检索成功的相册数。
- “已存配图”按有至少一张在用配图的报道计数。部分图片缺失或仅含无图说图片的旧归档也计入“归档不完整”，两项可能重叠。“已知图位缺少”按每篇报道的图片地址去重，尚未取得图片地址的报道没有估算张数。
- 若当前版本的图位已存满单篇上限，额外列出这部分未存图片及涉及的报道数。单篇最多存 32 张、合计 4 MiB。最后一张图经压缩仍无法放入剩余容量时，补图任务会记录容量限制。可恢复的下载或存储错误仍按原策略重试。
- “无公众号补图任务”只统计归档不完整且本次确认没有任务记录的报道。旧任务的来源限制仍可能影响整个队列的冷却。任务配置有效不代表该任务最近运行成功。
- 脚本调用可用 `npm run -s release:status -- --json`。退出码 0 表示服务就绪且统计可读，1 表示服务、版本或查询需检查，2 表示看到发布窗口或锁。发布中的快照可能跨版本，稍后再查。发布成功仍以 `release:prod` 的回执复核为准。

### 从校外经 Mac mini 发布

当本机不能直达学校服务器时，可用已接入同一 Tailscale 网络且能访问学校内网的 Mac mini 转发 SSH。先核对两台主机的 SSH 主机密钥，并确认本机能够分别以非交互方式登录。将下方的用户名与主机名替换为实际值，每个本地仓库只配置一次。

```bash
git config --local mamage.schoolJump 'operator@mini.example'
npm run release:prod
```

配置保存在本机 Git 仓库中，关联的工作区共享这项设置。预检、发布和维护命令都会使用这台跳板，目标仍是学校服务器。两段 SSH 均严格校验主机，跳板只转发连接，私钥及 SSH agent 不转发。脚本会复用本次连接，失败不会自动切到另一台服务器重试写入。

若 GitHub HTTPS 推送经常中断，但 GitHub CLI 能查询工作流，可以选择让推送也经过这台 Mac mini。本机需要支持 Unix 套接字转发的 OpenSSH 和支持 Unix 套接字代理的 Git/libcurl。仅在需要这条路径的仓库配置一次。

```bash
git config --local mamage.githubViaSchoolJump true
npm run release:prod
```

这项设置仅适用于学校自动发布以及本项目的 GitHub HTTPS 地址。Git 在本机通过私有临时套接字推送，使用 HTTP/1.1，完成推送阶段就移除套接字。GitHub 分支优先通过官方 API 重新读取。Gitee、CI 查询与产物下载沿用原连接。使用 `git config --local --unset mamage.githubViaSchoolJump` 可单独关闭这项设置。

回到校内可用 `MAMAGE_SCHOOL_JUMP=direct npm run release:prod` 临时直连，或执行 `git config --local --unset mamage.schoolJump` 清除本机配置。环境变量也可指定临时的 `user@host`。下文手写的原生 SSH 命令不会读取 Git 配置，校外执行时需手动加上 `-J user@host`。

### 失败和重试

GitHub 查询和下载遇到短暂网络错误最多重试两次。测试失败、网络中断或主线变化不会触发强制推送或自动回滚。已快进的本地主线和已完成的推送会保留。确认故障已解决、当前分支仍是目标提交后可重跑同一命令。若显示 `rollout`、`proof` 或 `close` 失败，版本可能已经上线，先核对当前回执 `~/mamage-deploy/current-kubernetes-release.json` 和锁，避免重复切流。

共享目录窗口在 CI 通过后才开启，成功、异常和可处理的中断都会尝试恢复本次窗口。若机器断电、网络中断或锁冲突导致窗口残留，先确认没有发布在进行，核实目录身份与 ACL。自动窗口的 `~/.mamage-release-window/ids` 首行为 `auto <编号>`。在发布机上用原编号执行 `ssh ubuntu@10.1.131.37 'bash -s -- auto-close <编号>' < scripts/school-release-window.sh`。手动窗口用下方的 `close`。校验不一致时保留记录，不强行清锁或覆盖权限。

需要停写或排空 worker 的迁移仍按下文的专项流程操作。通用集群安装与存储要求见 [Kubernetes 部署](kubernetes.md)。

## 开发和发布

开发分支从最新的 `origin/main` 建立。开发与发布使用同一个提交历史，验收后在干净的 `main` 上执行 `git merge --ff-only <开发分支>`。如果不能快进，先在开发分支合入主线，解决冲突后重新测试。不要在名为 `.local` 的目录里启动 Vite，开发服务器会拒绝加载该路径下的文件。

- `npm run dev` 和 `npm run dev:preview` 启动本机前端、API 和独立 MySQL。开发改动只保存在本机。
- 需要真实数据时按[开发说明](development.md)显式执行 `npm run dev:sync`。同步只读，重启后使用新副本，发布流程不读取开发副本。
- `npm run test:workspace:isolated` 使用临时 MySQL。CI 同时运行 API、前端、浏览器、部署脚本及 Helm 测试。
- `npm run release:preflight` 通过 SSH 只读检查发布锁、空间、部署状态和固定基础镜像，并列出 API、Web 的现有副本数与所需 guard 数。旧 worker 兼容性在正式发布的远端阶段检查。
- `npm run deploy` 从干净主线发布整个版本。需要 Git、可访问仓库及 Actions 的 gh、SSH 和 Node.js。已推送两端时可用 `-- --skip-push`，仍会检查远端和 CI。`-- --verify-only` 验证已推送的版本与构建产物，也会通过 SSH 做主机预检。

### 发布材料与学校目录权限

发布脚本按同一个提交准备两份材料。远端源码包排除 `apps/web/`、`docs/{prototypes,audits,research}/` 和 `scripts/**/*.test.cjs`，使用 Brotli 压缩，接收后核对原始大小与 SHA-256 再解包。前端由 CI 校验过的 `web.tar.gz` 单独传输。服务器使用 `Dockerfile.web.release` 打包，无需再次构建前端。若更改远端构建输入，请同步检查 `releaseSourceArchive` 的排除项。

已装发布用 Node 的主机会在预检时检查账号主目录及三个发布目录的属主、链接和写权限。上传登记及服务端认领会复查。源码压缩传输，按解压后大小预留空间，仅在本次私有目录内按普通源码权限解包，私有覆盖文件保持 `0600`。异常上传可用 `npm run release:plan-failed` 查看，命令不清理文件。

若三个目录均因共享 ACL 呈现 `0770`，经授权可在发布前临时收紧这三个目录的 ACL 掩码。此操作会暂停其他账号对目录顶层的写入。先完成 CI 再开窗口。正常独占目录无需此步骤。可在独立临时目录运行 `bash scripts/test-school-release-window.sh` 演练，要求 Linux 支持 POSIX ACL。

```bash
ssh ubuntu@10.1.131.37 'bash -s -- open' < scripts/school-release-window.sh
npm run release:preflight && npm run deploy -- --skip-push
# 发布成功或失败后均需关闭，连接中断时先核对服务端锁和发布回执。
ssh ubuntu@10.1.131.37 'bash -s -- close' < scripts/school-release-window.sh
```

窗口仅改变三个目录本身的访问掩码，不修改历史文件、默认 ACL 和主目录权限。关闭时复核设备号、目录编号和完整 ACL。若锁仍存在或权限被其他人修改，保留 `~/.mamage-release-window` 内的原始记录供核对，先处理冲突再恢复。不要删除正在使用的锁。

首次跨越 009、011 时按[维护窗口流程](maintenance-release-preflight.md#从候选构建到恢复流量)操作。先验证整包候选和备份，暂停写入，排空并挡住旧 worker 重启；在停写状态验证切换备份后才执行迁移。复核完成后用同一对镜像摘要启动新 API/Web，再恢复写入。

首次跨越 010 或 012 时按同一预检页完成对应写入交接。只涉及 010 或 012 时可限定在照片上传或阅读副本写入范围。013 是在线索引，可单独执行并核验后走普通全量发布。

014 是活动网页 worker 的视觉进度交接。首次跨越时暂停并排空旧活动网页 worker，防止旧 API、guard 和独立进程在交接期间重新领取任务。同时暂停会新增或改变媒体版本的照片写入，避免列与触发器分步创建期间漏记。验证停写后的切换备份，再运行独立迁移。启动新整包前核对 `photos.activity_media_version`、对应索引、`activity_web_polls.last_visual_at/last_visual_photo` 和两条媒体版本触发器。若迁移中途失败，保持停写并核对已生效的对象和账本后再决定恢复或继续。隔离验收应确认媒体修改推进版本、纯元数据修改不推进，以及新 worker 接续视觉进度后再恢复写入。

远端普通发布在构建前和创建 guard 前校验 014 的迁移文件与 worker、DAO 的兼容性。账本已有 014 也会检查实际在线 API。维护完成后，只有在线和候选都携带相同的 014 且实现视觉进度协议，才可继续普通发布。

可在本机用两份已解包源码预查同一兼容规则，两个参数均指向相应版本的 `apps/server` 目录。真实账本和运行镜像仍由远端阶段核验。

```bash
node -e 'require("./scripts/deploy-kubernetes-remote.cjs").assertReleaseSourceCompatibility(process.argv[1], process.argv[2])' \
  "$BASELINE_API_DIRECTORY" "$CANDIDATE_API_DIRECTORY"
```

## 更新流程

1. 推送前预检学校机器，预留 12 GiB 和 64 MiB 暂存空间。两端主线都要与同一提交一致。
2. 只接受这个提交由 main 推送触发、最终成功的 GitHub Verify 工作流。CI 将浏览器测试使用的前端产物保存 14 天。下载后检查 SHA256，再核对两端主线与服务器。产物过期时重新运行对应提交的工作流。
3. 从同一提交导出源代码，上传经过验证的前端包并在服务器复核摘要。取得发布锁后，若候选包含 009–012 或 014，先检查在线各 API 副本的固定镜像摘要、包内迁移和对应写入代码，账本已登记也要检查。核对 guard 和候选使用同一数据库地址、端口和库名，核对在线副本的 MySQL 实例 UUID 和迁移账本；守护 Pod 与候选 API 在各自接流前亦须核对。随后校验副本数和共享卷配置，检查发布归档与 Docker 存储各有至少 12 GiB 可用空间，并核对迁移账本。每次尝试都用独立标签完整构建 API 和 Web 镜像，构建后验证本机 CPU、原生依赖和 Nginx。
4. 导入前按 K3s CRI 报告的实际存储位置，给镜像内容、解包层和数据库快照预留空间；共用文件系统时合计预算。Web 从在线 Pod 读取同一共享卷的可用空间，按缺失的哈希文件和 guard 并发复制量预检，切换前再查一次。镜像通过检查并导入后，保存切换前的完整数据库快照，校验 gzip，记录媒体数量、目录状态和授权。快照预算使用现有数据库的表和索引大小估算。
5. 创建 guard 前再次核对 API 基线的 worker 兼容性。固定副本按当前 Deployment 的副本数创建 guard。有 HPA 时按当前副本数与 `maxReplicas` 的较大值预留，计划写入 `guard-capacity.json`。guard 分配到现有健康副本所在节点，检查磁盘压力和准入，全部调度、就绪并确认容量没有增长超出计划后才开始切换。逐个更新 API 和 Web，每组候选达到当前期望副本数并进入 EndpointSlice 后才摘下该组旧 guard。启用 HPA 的候选 API 还须在新 HPA 上下限内维持切流前的 API 副本容量。交接期间按 Pod UID 核验数据库后才标记接流。换代或扩容的 Pod 必须重新核验；整版验收完成后恢复 Chart 的常规 selector 和 HPA 自治。交接期间短暂共存，候选 API 必须兼容旧 Web，旧版与候选也须兼容当前数据库和共享资源。每个 Web guard 均从同一共享卷验证候选哈希资源。 接流前核对 Pod 实际运行的镜像身份。运行时可报告固定摘要、节点平台的 manifest 摘要或该 manifest 所引用的 config ID。旧标签 guard 则与同节点基线的运行镜像核对。
6. 核对数据库 Pod、受保护记录、健康接口和线上首页。回执写入提交、本次镜像标签、不可变镜像摘要、CI 运行编号与前端摘要，原子替换当前版本指针，再按 Pod 的终止配置清理已摘流 guard。guard 清理失败会写 `guard-cleanup-warning.json`，已验收版本继续服务。
7. 保持发布锁，执行学校环境的回收检查。回收失败会告警，已经健康上线的版本继续运行。检查告警和保留清单后可单独重试。
8. 回执和当前指针均匹配、guard 已清理且回收无告警时，释放本次专属的 `source` 子目录。失败或待调查时保留暂存目录，发布归档的 `source-stage.json` 记录位置。历史目录、私有覆盖文件、回执、日志、备份和回滚镜像保留。

学校机器默认固定已经通过原生兼容验证的基础镜像 ID。更换镜像时使用 `MAMAGE_COMPAT_BASE_IMAGE`、`MAMAGE_WEB_BASE_IMAGE` 指定完整摘要并先验证运行时。Sharp 版本变化需要重新做兼容构建。其他集群可通过 `MAMAGE_DEPLOY_HOST`、`MAMAGE_NAMESPACE`、`MAMAGE_RELEASE` 指定，自动回收只针对学校。私有 Helm 覆盖文件由 `MAMAGE_HELM_VALUES` 传入，不入库。

仓库默认和学校 HTTPS 示例沿用 API、Web 各一副本。[Kubernetes 多副本示例](kubernetes.md#多副本运行)配置双 API、双 Web 和 RWX 共享卷。全量发布需要同时容纳在运行的工作负载、guard 及 Deployment 滚动余量。脚本的镜像导入仅覆盖执行导入的 K3s 节点；多节点部署须另行保证目标节点已有对应摘要的镜像，且共享卷和调度策略允许交接。准入、镜像或容量不足导致 guard 无法全部就绪时，保留原流量。

## 学校生产机的回收边界

- `npm run release:plan` 列出候选文件和预计释放的快照字节数。`npm run release:retain` 在独占锁内重新验证并执行。保留当前版本和上一个不同提交的已验证版本，校验本地备份和对应镜像。解密校验最近 36 小时内的对象存储备份后才能回收历史快照。
- 只处理与成功回执完全匹配的旧版 `database-before.sql.gz` 和带有相同提交及摘要的 Docker 发布标签。保护运行中镜像、兼容基础镜像、异常目录、无回执目录、带 `.keep` 的人工保留项和迁移备份。未处理事故由维护人员核实后单独处理。发布回执、审计记录及配置保留在受限目录。K3s 自有镜像由集群管理。
- 删除符合条件的旧快照前，先落盘写明文件身份和备份凭据。若删除中断，重新执行 `npm run release:retain` 会重新验证备份和保留范围后继续。旧版回执仍按原标签核对，已被历史重试覆盖的标签需人工核实。
- 只对标识为 MaMage 的可回收私有构建层设置 2 GiB 软预算，超出按旧到新逐项处理。无法归属的缓存、共享层和卷不参与。
- `npm run release:restore-test` 在独占锁下执行恢复演练。创建 Job 前要求能确定一个可调度节点，并检查该节点实际 kubelet 文件系统的余量。按最近已验证备份的密文大小预算下载、解密 tar 和解包同时占用的空间，并校验 `backup.workSize`（默认 4 GiB）。MySQL 的临时卷上限为 6 GiB，导入峰值以现有库的表和索引大小加余量估算。解密和校验后，MySQL 只挂临时卷，经本地套接字导入。演练退出时清理 Job 及其 Pod，调用中断时由 Job 的运行时限和结束后 TTL 兜底。若报清理失败，按报出的 Job 名复核。

恢复回执记录导入的备份摘要、实际 MySQL 版本、关键表行数及 `restored.activity014`。旧快照完全没有 014 时记录 `not-installed`，只证明旧库已导入。若有 014 回执或结构，必须完整匹配，随后用隔离库内只有照片读写权限的账号执行合成插入、元数据更新和媒体更新，并回滚。触发器保留原定义者。数据库快照通常不含 MySQL 账号与授权，若原定义者缺失或失权，演练失败。需要在独立恢复环境按经批准的授权记录重建账号后再验收。演练只证明所用 MySQL 版本及隔离授权下的行为，真实库授权仍走维护窗口的只读核验。

015 恢复验收从同一份标准 `mysqldump` 的写入语句建立隔离对照，核对恢复后的总行数、草稿与渲染快照数、按主键排序的内容摘要。即使导入时关闭了外键检查，也会重新检查项目引用及渲染任务归属。回执中的 `restored.videoPublicationsData` 只含计数和摘要。尚未安装 015 的快照记录 `not-installed`，已安装但无文案的快照可通过零行验收。对照表也占用恢复临时卷，需给 015 数据预留额外空间。验收始终以所选快照为基准，活库后续写入不参与比较。

### 演练指定的停写快照

在获准保管该快照的本机验收环境使用预加载的可信 MySQL 镜像。将 `database-before.sql.gz` 和捕获回执 `snapshot.json` 放入 `~/mamage-deploy/maintenance/<attempt>/`。部署根、维护目录和本次目录均须归当前账号所有且权限为 `0700`；两份文件须为私有普通文件，无符号链接或硬链接。

捕获时在同一停写窗口记录 `attempt`、压缩文件的 `databaseSHA256` 和 `bytes`、完整提交 `baseline` 和 `candidate`、`namespace`、`release`、`deploymentUid`、`databaseUuid`，以及带时区的 `fencedAt` 和 `capturedAt`。先确认 Deployment 与源库身份匹配，再捕获快照。传递回执时同时经可信渠道传递预期摘要。演练只核对本机文件与捕获回执，源库身份及停写事实由捕获方核验。

```bash
umask 077
node scripts/verify-release-backup.cjs \
  --attempt "$ATTEMPT" --sha256 "$SNAPSHOT_SHA256" \
  --image "$LOCAL_MYSQL_CONFIG_ID" --docker-socket "$LOCAL_DOCKER_SOCKET" \
  > "$HOME/mamage-deploy/maintenance/$ATTEMPT/restore-receipt.json"
```

使用已获准且正在运行的本机 Docker Unix socket。命令使用本机发布独占锁，将打开的快照文件经 stdin 交给断网、只读根的临时容器，不挂载宿主机目录。容器内 MySQL 只监听 Unix socket，数据使用最多 6 GiB 的临时卷。演练不拉镜像、不读取 `backup:latest` 或生产凭据。先比对文件摘要，再比对实际导入的压缩字节摘要。只有导入、校验和清理都成功才输出 `source: maintenance-snapshot` 回执。

复用回执时核对本次维护尝试、源身份及快照摘要。恢复写入、切换目标或更换快照后重新取证。当前独立维护预检仍需操作者从这一对回执摘录摘要和核验结果；本机锁不能替代维护窗口的集群端停写与排空。既有 `npm run release:restore-test` 继续验证异地最新备份。

需要验证旧快照升级时，可在一次经授权的隔离恢复会话中保留同一份已验摘要的库，先记录原始恢复结果，再依次做候选迁移、结构和行为核验。按备份摘要、候选镜像和目标 MySQL 版本记录结果。不同版本或需要重跑迁移前状态时，从原始快照或干净副本开始。标准演练命令仍在结束后清理临时库。

## 失败与回退

详细日志、导出数据与回执在 `~/mamage-deploy/releases/`，权限仅限部署账号。当前成功版本记录在 `~/mamage-deploy/current-kubernetes-release.json`。

切流前的准入或调度失败会清理已创建的过渡 Pod。切流或整版验收失败时，脚本先恢复 Web、再恢复 API。每次回切先确认旧 guard 已重新成为健康端点，再收窄 Service selector。无法确认旧 guard 健康时，保留该 Service 当时的路由。

按 `traffic-recovery.json` 核对实际回切结果，参考 `helm-revision-before.json` 和 `service-selectors-before.json` 审核 Helm 回退或继续修复。恢复 Helm 工作负载后，确认受管 Pod 能接流，再摘下旧 guard。流量回切不恢复 Helm revision 或数据库。代码回退须兼容现有 schema、009–012 和 014 的写入及 worker 协议，以及人物维护权限。014 已登记时，普通入口拒绝缺少 014 的候选。回退到较早的兼容版本需要保留 014 的列、索引、触发器及视觉进度，并核验其继续使用同一进度协议。首次跨越 014 时，禁用可能重启旧 worker 的 Helm 自动回退。失败时保持受影响入口停写，优先前滚，数据库恢复走经审批的事故处置。013 索引可随代码回退保留。残留 guard 或临时 selector 会拦截下一轮发布。

## 加密备份

Chart 的 `backup.enabled` 启用每日 02:35（Asia/Shanghai）CronJob；禁止重叠运行，最长 30 分钟。MySQL 单事务导出与运行配置使用 AES-256-GCM 流式加密后写入独立对象前缀，并完整回读校验 SHA256 和体积，成功才写入运行状态。

加密密钥必须位于单独的 Secret，并在另一台设备离线保管；不要仅备份密文却遗失密钥。运行 Secret 与 ConfigMap 均包含在加密包内。原始照片、视频仍在对象存储，不复制到应用服务器；对象版本保护与存储平台的独立备份负责原件恢复。版本保护不能替代异地备份。

`scripts/configure_storage_protection.js` 默认只读，`--apply` 才开启版本保护及规则：原件仅清理 7 天未完成的分片，不到期删除完整原件；加密备份保留 35 天并清理旧版本。规则保留其他所有者的配置。

恢复先用 `scripts/backup.js extract --input <密文> --output <新私有目录> --key-file <私钥文件>` 校验认证标签与文件摘要，再手动恢复到全新的隔离数据库。该工具不运行 SQL、不覆盖现有目录。演练应核对所有表的数量、文件夹摘要与授权，不直接对生产库测试恢复。

## 学校接入

面向用户的网站 HTTPS 与钉钉必须使用学校域名、受信证书及学校应用凭证。配置示例在 `deploy/helm/values.school-https.example.yaml`。`npm --prefix apps/server run integrations:check` 检查配置及 HTTPS 可达性。资料不齐时保持禁用，不使用个人域名或要求用户安装自签名证书。

PhotoStory 后端使用[独立的图库 HTTPS 入口](library-service-setup.md)，只在校内节点的 8443 端口为指定来源提供服务。其证书信任限于调用方客户端，不改变网站和登录回调地址。
