# 维护窗口发布预检

本页补充[全量发布](deployment.md)和 [Kubernetes 迁移与回退](kubernetes.md#迁移与回退顺序)。普通滚动发布沿用现有入口。涉及旧版写入或 worker 与新版语义不兼容时，先安排维护窗口。预检只读本机 Git 和显式给出的 JSON 文件，不连接数据库、集群、Git 远端或对象存储，也不启动迁移、播种或发布。

## 一次发布的证据

从上次成功回执取得当前部署 SHA，从本次候选记录取得目标提交 SHA。由获授权的操作者通过独立只读会话导出 `schema_migrations.filename`。只保留文件名数组，放到仓库外。示例查询如下。

```sql
SELECT COALESCE(JSON_ARRAYAGG(filename), JSON_ARRAY()) FROM schema_migrations;
```

在仓库根目录执行预检。`--worktree` 可预览尚未提交的 SQL，始终退出 2。提交后用实际候选 SHA 复核。

```bash
node scripts/maintenance-release-preflight.cjs \
  --baseline "$BASELINE_SHA" --candidate "$CANDIDATE_SHA" \
  --ledger "$MIGRATION_LEDGER_JSON"
```

输出 `pending` 是候选有而账本没有的 SQL，`changedApplied` 是基线与候选中内容变化的已应用 SQL，`appliedNotInCandidate` 是账本有而候选缺失的条目。后两项先核对版本来源，勿通过修改账本来消除差异。已审核的在线索引可随代码回退保留，预检会单列到 `retainedOnlineMigrations`。`migrationChecks` 列出本次触发的检查，`maintenanceMigrations` 列出其中需维护窗口的迁移。预先执行 SQL 只会清除 `pending` 中的条目，部署基线与候选有差异时仍须核对交接。`unclassifiedMigrations` 列出相对部署基线新增或修改的未分类 SQL，需先审核兼容性并补分类。退出 2 表示仍有待核对项，退出 1 表示输入或本机检查错误，退出 0 仅表示所提供材料一致。工具不证明数据或线上状态与输入一致，也不授予发布许可。

在同一维护窗口取得备份、恢复和停写证据后，可加 `--evidence "$EVIDENCE_JSON"` 复核。以下字段是从实际操作记录摘录的无凭据摘要。`databaseSHA256` 与 `restoredDatabaseSHA256` 分别取自所选备份和实际演练导入的数据库文件。两者必须是同一文件的 64 位十六进制摘要。不要以一份较早的 `restore-test` 结果证明本次备份可恢复。

```json
{
  "candidate": "0000000000000000000000000000000000000000",
  "backup": {
    "databaseSHA256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "restoredDatabaseSHA256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
  },
  "news": { "writesStopped": true, "workersStopped": true, "workerHandoff": "drained-and-fenced" },
  "upload": { "overlap": "drained" },
  "archiveImages": { "writesDrained": true },
  "activityWeb": {
    "baseline": "1111111111111111111111111111111111111111",
    "workerHandoff": "drained-and-fenced",
    "mediaWritesStopped": true,
    "schemaVerified": true,
    "progressVerified": true
  }
}
```

`upload.overlap` 可记录 `disabled`（旧版仍接流时，客户端暂不启用带键上传）、`drained`（停止接受新请求并排空旧路径）或 `verified-compatible`（有隔离验收证明旧新版交接中的带键重试仍能正确去重）。这些字段是操作事实的记录，不是让工具执行对应动作。维护窗口回执另保留备份位置、演练结果、实际停写范围和核验时点。

`news.workerHandoff` 仅用于 011。确认旧写稿入口停止接单，正在执行的调用已完成或已逐项记录为结果未确认，所有旧 worker 实例均已退出，且旧 Deployment、guard 或独立进程在迁移和新版接管期间都无法重新启动后，才记为 `drained-and-fenced`。仍待领取的任务可以保留；结果未确认的老任务保留原状态供新版判定，勿批量改回 `pending`。摘流、当前没有 leader 或队列暂时为空都不足以证明旧 worker 已退出。验收记录应包含旧 workload 清单、最后退出时点及防止重启的措施。

`archiveImages.writesDrained` 对应 012。暂停并排空旧版活动报道关联和跨相册复制等会创建阅读副本的入口，确认这些请求只会到新版后恢复。旧版可能写下阅读副本却缺少归档图片，旧 URL 缓存无法可靠补回该版本的图片。仅有 012 时可安排这段局部写入交接，无需暂停写稿 worker。

### 014 首次接管

首次跨越 014 只能走维护窗口。先用实际基线和候选 SHA 运行本机预检，确认候选包含新版活动轮询逻辑。即使 014 已入账或预检返回 `maintenance-evidence-consistent`，只要 `activityWebOrdinaryReleaseBlocked` 为真，仍走维护窗口，禁止启动旧 API guard。停掉旧活动轮询 worker 并阻止其重启，排空照片与活动媒体写入，验证同一份切换备份可恢复。证据中的 `activityWeb.baseline` 填本次实际部署基线 SHA。

停写后按下文步骤运行候选镜像的迁移命令。建触发器前核实 binlog 配置允许迁移账号创建触发器，且触发器定义者会在发布后继续有效。随后由独立、获授权的核验账号在**同一目标库**运行候选镜像内的命令。

```bash
node scripts/run_migrations.js --verify-schema
```

该命令连接数据库并持有迁移会话锁，只查 009–012 和 014 的回执与结构，以及 014 两个触发器定义者对 `photos` 的直接 `TRIGGER`、`SELECT`、`UPDATE` 授权。核验账号须能看到触发器并执行对应的 `SHOW GRANTS`。仅靠角色授权、存在部分撤权或无法查看授权时，保持停写并由 DBA 核实。命令不执行迁移和业务写入，也不验证触发器执行或轮询结果。结构及授权验收通过后记录 `schemaVerified`。用同一候选镜像和目标 MySQL 版本在隔离恢复库执行照片插入、媒体更新、纯元数据更新及轮询水位接续，结果符合预期后记录 `progressVerified`。

重新导出账本，带 `--evidence` 复跑本机预检，再走维护切换。预检只比较本机材料，退出 0 不替代集群验收。禁止自动回退到缺失、改写或不兼容 014 的版本。失败时保持停写，优先用保留原 014 及新版轮询语义的版本修复。数据库恢复须另行审批并按切换备份演练执行。

## 从候选构建到恢复流量

1. **先验证整包候选。** 固定同一提交的 API/Web 镜像摘要、CI 运行号和 Verify Web 包摘要。在隔离环境验证这对最终镜像，核对 CI 中 MySQL 8.4 和 9.6 的 `workspace-integration` 均通过。普通发布会创建旧版 API guard，远端脚本在构建前和创建 guard 前核对各副本是否已兼容 009–012 和 014。预先执行 SQL 或提供本页证据不改变普通入口的判定。010／012 单独跨越时可按对应写入范围安排局部交接。维护窗口由运维先在隔离或已批准的构建位置产出这对候选，再准备基于同一对镜像且不会启动旧 API 的 Helm 整版切换方案。单次迁移 Job 只完成数据库变更。
2. **验证恢复，建立停写点。** 从选定备份在独立 MySQL 中恢复并核对关键数据，先用同一候选镜像演练迁移。窗口内阻止新写入，排空或记录在途任务，确认旧 API、旧 worker、旧 guard 和独立写入者符合停写范围。若演练用的是停写前快照，停写后再生成切换备份，并验证该份备份可恢复。路由摘流不会阻止旧 API 内置 worker 领取任务。
3. **单独跑一次迁移和按需播种。** 在经批准的一次性作业中用候选 API 镜像运行 `node scripts/run_migrations.js`，以同一个已核对的数据库为目标。会话锁只串行化迁移 runner。出现 SQL 失败时保持停写，核对实际结构与账本，按已演练步骤修复或恢复。渠道模板表确为空且本次确需初始化时，再由同一候选运行 `node scripts/seed_channel_templates.js`。现有表有任意记录时 seeder 跳过，新增渠道或模板版本需要另有受审的数据变更。
4. **复核再启动整版。** 使用迁移后重新导出的账本和本次证据复跑检查。核对结构与数据，再以已审核的 Helm 整包启动新 API/Web，并验证新 worker 的协调与恢复。检查就绪探针、Web 产物、授权和关键业务后才恢复写入。记录镜像摘要、Helm revision、备份与恢复摘要、迁移结果和流量状态。代码回退须先确认旧版兼容当前 schema 和写入协议。首次跨越时避免 Helm 自动回退重启不兼容版本。恢复数据库是单独的事故处置。

## 009 至 014 的核验边界

| 候选变更 | 切流前核验 |
| --- | --- |
| `20261226_009_ai_news_receipts_and_scope.sql` | 按迁移文件要求暂停旧写稿入口及 worker。核对 `ai_job_batches`、`ai_jobs` 的列和 `uq_ai_news_batch_receipt` 唯一索引。组织归属只从能确认的原小组回填，未知范围继续留空。用隔离夹具验收跨组织拦截、同键重试、配额和待处理任务接续。账本已存在仍需核对旧新版本交接。 |
| `20261226_010_photo_upload_receipts.sql` | 核对 `photo_upload_receipts` 的列、租约精度与主键。SQL 使用 `CREATE TABLE IF NOT EXISTS`，账本有记录不能证明既有表结构正确。带同一 `clientRequestId` 的重试若可能落到旧处理器，先选择并验证上述上传交接方式。用隔离夹具验收同键同内容返回同一照片、改内容冲突和租约接管。 |
| `20261226_011_ai_news_dispatch_and_receipts.sql` | 旧 worker 会重新领取已有 `running` 状态但没有落盘结果的任务。新 worker 在调用模型前持久化 `dispatch_started_at`，对没有结果的旧 `running` 任务或已派发任务记录 `MODEL_OUTCOME_UNKNOWN`，防止重复调用和计费。两代 worker 使用同一任务锁，但锁仅防同时处理，旧 worker 后续仍可能重派。核对 `ai_jobs.dispatch_started_at`、`failure_code` 和 `ai_news_job_receipts` 主键，离线验收已有结果接续、不确定调用不重派及单次请求回执去重。开始新版后，恢复旧 worker 前须另行核对已派发任务与回退方案。 |
| `20261226_012_activity_article_images.sql` | 新增独立图片表，先应用 SQL 再启动新 API。核对 `(asset_id, image_key)` 主键及外键删除级联。切换期间保护新建或复制的阅读副本，隔离验收副本带图、删副本级联和旧归档无图时的表现。不要用旧 URL 缓存回填。 |
| `20261226_013_photo_owner_pagination_index.sql` | 在线新增或复用等价可见索引，读写协议不变。普通全量发布前独立执行并核对账本和索引。预留索引构建空间，检查长事务。迁移要求 `ALGORITHM=INPLACE, LOCK=NONE`，但仍须取得元数据锁，失败时检查索引现状和账本后再重试。代码回退可以保留已建索引。 |
| `20261226_014_activity_web_progress.sql` | 核对照片媒体版本与索引、活动轮询的两个水位列和两个照片触发器。DDL 分步提交，中断时使用候选执行器核对并接续已完成步骤。结构有偏差时保持停写，先核实差异。 |

以下查询可在经批准的只读会话中核对实际定义。用候选 SQL 作为预期结构来源。

```sql
SHOW CREATE TABLE ai_job_batches;
SHOW CREATE TABLE ai_jobs;
SHOW CREATE TABLE ai_news_job_receipts;
SHOW CREATE TABLE photo_upload_receipts;
SHOW CREATE TABLE activity_article_archive_images;
SHOW INDEX FROM photos;
SELECT channel_key, version, is_active FROM channel_templates ORDER BY channel_key, version DESC;
```

维护或写入交接完成后，基线和后续候选须携带相同的 009–012 和 014，并兼容其写入协议，才可走普通发布。普通发布不会切换数据库目标。使用新 Secret 名但仍指向同一地址、端口和库名的凭据轮换可继续普通发布。线上 API Deployment 和全部对应 Pod 必须稳定运行同一摘要固定的镜像。远端从每个 Pod 的只读镜像核对迁移文件摘要和对应 worker、路由和 DAO 的代码特征，并独立核对迁移账本和 MySQL 实例身份。检查读取的是运行副本，发布回执、Helm 配置中的提交号和账本本身无法证明旧 worker 兼容。代码重构若改变探测特征，须调整检查并做离线回归。

本机预检只比较显式材料。当前仍需要运维提供候选镜像交接、集群端停写排空和维护切换。普通入口的护栏只覆盖该 Helm release 的 API Pod，维护操作者仍须核验独立 worker、历史裸机进程和并发运维操作。[完整发布说明](deployment.md)
