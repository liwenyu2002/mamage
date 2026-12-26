# 离线 API 基础镜像与中文字幕验收

旧学校固定底座若使用仓库记录的旧配方，会在 `check-api-base.cjs before` 阶段报 `Dockerfile.api changed`，早于 npm 和字幕预检。当前普通底座配方安装 fontconfig、Noto CJK，并检查 FFmpeg 的 libass 字幕滤镜。新兼容底座继承这些文件和 `/opt/playwright`，再加上针对基线 x86-64 编译的 libvips、libheif 和 Sharp 扩展。兼容底座保存两份配方供刷新核对。实际字形须用镜像内的 FFmpeg 烧录并解码验收。

`Dockerfile.api.refresh` 保留配方、原生依赖锁、Sharp 和 Playwright 浏览器预检。随后以 API 用户运行断网的中文字幕预检，最后在 npm 整理后再次核对原生运行时。字幕探针使用合成的「一、十、三」，检查字形笔画及烧录后的视频流。

## 从冻结提交构建

在获准访问构建依赖的 Linux amd64 构建机上，从已经审阅、CI 验证的完整提交导出干净源码。保留完整提交 SHA、基础镜像引用、配方及 lockfile 摘要、构建机平台与构建日志。当前配方仍需下载 Debian、npm、Playwright、Python、模型权重和兼容编译依赖。相同提交提供可重跑的输入，依赖仓库和镜像构建时间仍可能导致不同产物摘要。

以下命令使用独立验收目录和本机验收标签。先将所需的固定 Node 基础镜像准备到构建机，并使用能解析本地 Docker 镜像的 builder。

```bash
revision="$(git rev-parse HEAD)"
stage="$(mktemp -d)"
git archive "$revision" | tar -xf - -C "$stage"
cd "$stage"
ordinary="mamage-api:base-${revision}"
compat="mamage-api:base-compatible-${revision}"
sha256sum deploy/docker/Dockerfile.api deploy/docker/Dockerfile.api.compat \
  apps/server/package-lock.json > recipe.sha256

docker build --platform linux/amd64 --label "org.opencontainers.image.revision=$revision" \
  -f deploy/docker/Dockerfile.api -t "$ordinary" .
docker build --platform linux/amd64 --label "org.opencontainers.image.revision=$revision" \
  --build-arg "API_IMAGE=$ordinary" -f deploy/docker/Dockerfile.api.compat -t "$compat" .
```

目标需要旧 x86-64 CPU 兼容时，选择兼容镜像。最终验收需要在独立且实际缺少 SSE4.2 的目标级 CPU 上运行。普通 CI 主机可以验证编解码和依赖，但无法代替该项。

## 验证镜像和离线刷新

对选定镜像执行断网、只读根、无额外 capability 的验收。验收容器只使用自身镜像和临时目录。以下示例选择兼容镜像。

```bash
image="$compat"
docker run --rm --network none --read-only --tmpfs /tmp:mode=1777,size=256m \
  --cap-drop ALL --entrypoint node "$image" scripts/verify_container_runtime.js
docker run --rm --network none --read-only --tmpfs /tmp:mode=1777,size=256m \
  --cap-drop ALL --entrypoint node "$image" scripts/test_migration_files.js
# 在实际受限 CPU 验证时将 EXPECT_LEGACY_CPU 设为 1。
docker run --rm --network none --read-only --tmpfs /tmp:mode=1777,size=256m \
  --cap-drop ALL -e EXPECT_LEGACY_CPU=1 --entrypoint node "$image" scripts/test_compatible_image_runtime.js
```

在与待发布提交一致的检出目录，用已加载的本地验收标签单独证明刷新构建可以断网完成。若 builder 需要获取构建前端或基础镜像，先在获准的准备阶段备齐，再隔离网络验收。

```bash
docker build --pull=false --network=none --platform linux/amd64 \
  --build-arg "API_IMAGE=$image" --build-arg API_REFRESH_OFFLINE=1 \
  -f deploy/docker/Dockerfile.api.refresh -t "mamage-api:offline-proof-${revision}" .
docker run --rm --network none --read-only --tmpfs /tmp:mode=1777,size=256m \
  --cap-drop ALL --entrypoint node "mamage-api:offline-proof-${revision}" scripts/verify_container_runtime.js
```

离线刷新复用底座的 `node_modules`，按候选 lockfile 整理纯 JS 依赖。新增的必需包若未安装且缓存缺少对应 tarball，npm 严格离线模式会报 `ENOTCACHED`。出现该错误时，先用候选 lockfile 在获准构建机准备完整底座，再复跑验证。涉及 Sharp、Playwright 或其他受保护原生依赖的锁变更，须走完整基座构建。

上面的额外验收同时使用 `--network=none` 和 `API_REFRESH_OFFLINE=1`。正式发布脚本沿用原刷新入口，当前未传离线参数。配方、运行时、锁文件或中文字幕验收失败时应停止使用该底座。

## 交付与可信摘要

在同一受控 builder 上生成下列收据，并通过独立可信渠道发给验收方。公开地址仅用于依赖准备，镜像和验收产物放在获准的受限位置。

```bash
docker image inspect --format '{{.Id}} {{.Os}}/{{.Architecture}} {{index .Config.Labels "org.opencontainers.image.revision"}}' \
  "$image" > api-base.identity
docker image save -o api-base.tar "$image"
sha256sum api-base.tar > api-base.tar.sha256
```

离线接收方先核对经认证的收据，再运行 `sha256sum -c api-base.tar.sha256`。在隔离验收 Docker 中加载归档后，重新检查基础镜像的完整 config ID、平台和 OCI revision，与 `api-base.identity` 逐项比对，复跑断网验收和刷新验证。归档文件的 SHA-256 用于传输完整性。环境覆盖 `MAMAGE_COMPAT_BASE_IMAGE` 所需的本地 `sha256:…` 取自验收后的 Docker config ID；K3s／OCI manifest digest 另由镜像导入验证流程记录。纯本地标签可能没有 `RepoDigests`。无需用标签或归档 SHA-256 推算任何 pin。

只有具备权限的操作者才在正式流程中采用已验收的完整 ID。保留现有 pin 和上一个通过验收的底座及其原始收据。如果新底座失败，保持当前已验证的运行镜像。只有旧底座对本次候选仍通过同一套刷新预检和字幕验收，才可用来重新生成候选。已接流的回退按 [发布说明](deployment.md#失败与回退)核对代码、写入协议和数据库兼容性。

## 空间与 CI

- 先按实际文件系统检查 Docker 根、构建工作区和归档目录的剩余空间。兼容编译期间要同时容纳普通镜像、原生编译中间产物、兼容镜像及导出 tar。接收方同时预留 tar、解包和加载层的空间。
- 发布侧 `build-budget.json` 区分刷新、冷构建和兼容编译，并分别保留 1、5、12 GiB 构建工作空间，另计镜像估算、兼容中间镜像、K3s 内容与解包副本、数据库快照和每个文件系统的余量。共盘合计。失败重试以当前剩余空间计算，参考已记录产物大小。构建之后仍按实际镜像大小复核。归档传输空间须在发布预算之外单独纳入它所在的文件系统。
- Containers 的普通 API 任务运行离线单测、同锁断网刷新和缺包负例。手动开启 `compatibility` 的任务额外用新兼容底座完成同锁断网刷新，检查刷新的字幕和原生编解码，并用该底座跑缺包负例。负例仅在临时上下文加一个缺失的必需纯 JS 依赖，要求 npm 对该 tarball 报 `ENOTCACHED`。配方不匹配、构建网络错误或任意其他失败都无法使负例通过。目标级 CPU 验收和固定摘要交接由单独流程完成。
