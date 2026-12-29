# MaMage 校内服务接入指南

校内后端可以读取获授权的工作空间、相册和照片，按关键词查找照片并下载原图。接口只接受 GET。此指南和同目录的 [OpenAPI 3.0 文件](openapi.yaml)、[Python 示例](example.py) 可以一起交给接入方，不包含真实地址、工作空间授权清单或密钥。

## 首次调用

由 MaMage 管理员确认调用服务的出口 IP 和工作空间范围。首次联调先用 `GET /api/integrations/library/v1/identity` 核对身份。服务开通后，在调用方后端选择一种认证方式。

| 变量 | 内容 |
| --- | --- |
| `MAMAGE_ORIGIN` | 管理员提供的内网 HTTPS 站点根地址，不含路径。示例域名 `https://gallery.example.invalid` 需要替换 |
| `MAMAGE_CA_FILE` | 使用专用证书时，指定管理员提供的图库 CA 公共证书路径。仅用于图库请求 |
| `OIDC_ISSUER`、`OIDC_CLIENT_ID`、`OIDC_CLIENT_SECRET` | 使用 Keycloak 时，从调用服务自己的后端配置读取可信 HTTPS realm 和客户端凭据 |
| `MAMAGE_API_KEY` | 使用独立服务密钥时配置。文档页的通用 Bearer 示例也可用短期访问令牌代入此变量 |

使用 Keycloak 时，登记服务账号的 `azp` 和 `sub`，默认配置 `mamage-library` 受众。如果学校只签发 `aud=account` 的服务令牌，需由图库管理员为该账号和固定校内出口单独启用兼容配置。后端向本校 Keycloak 的 `/realms/{realm}/protocol/openid-connect/token` 提交 `client_credentials` 请求，用返回的 `access_token` 访问图库。令牌在内存缓存，到期前重新获取。仅将客户端密钥发送给可信的 SSO，避免凭据进入前端代码、URL、仓库或日志。

每次请求均使用 `Authorization: Bearer <访问令牌或服务密钥>`。无需用户登录或填写来源地址。以下是独立密钥示例。

```sh
curl --fail --silent --show-error \
  -H "Authorization: Bearer $MAMAGE_API_KEY" \
  "$MAMAGE_ORIGIN/api/integrations/library/v1/workspaces"
```

示例响应中的 ID 仅作演示。后续调用使用实际返回的工作空间 ID。

```json
{"workspaces":[{"id":12,"name":"校园影像","organizationId":2,"organizationName":"示例学院"}],"nextCursor":null}
```

## Python 快速试用

在解压目录下运行。请核对图库 CA 证书的 SHA-256 指纹，保留系统和 SSO 的证书设置。部署了独立网关时，可用 `python3 example.py --health` 检查 TLS 和后端，不读取图库数据。示例只依赖 Python 3 标准库，自动翻页，每行输出一条 JSON。下载命令把一张原图保存在当前目录，不覆盖同名文件。

Keycloak 模式会自动获取短期令牌，并核对返回的客户端 ID。下面的列表、查询和下载命令均可加上 `--keycloak`。

```sh
python3 example.py --keycloak --identity
python3 example.py --keycloak --workspace 12 --query "社团 合影"
```

使用独立服务密钥时执行以下命令。

```sh
python3 example.py --identity
python3 example.py
python3 example.py --workspace 12
python3 example.py --workspace 12 --album 85
python3 example.py --workspace 12 --query "社团 合影"
python3 example.py --workspace 12 --album 85 --query "社团 合影"
python3 example.py --workspace 12 --download 178
```

## 接口

以下路径统一加前缀 `/api/integrations/library/v1`。每次业务请求必须选定一个工作空间。拥有全部工作空间权限的调用方可先列出工作空间，再逐个查询。

| 路径 | 返回值 |
| --- | --- |
| `/identity` | 返回服务名、服务账号标记、客户端 ID、只读标记和管理员标记，不读取工作空间。使用独立密钥时客户端 ID 为 null |
| `/workspaces` | 授权范围内未归档的工作空间，数组字段为 `workspaces` |
| `/workspaces/{workspaceId}/albums` | 该空间的相册，数组字段为 `albums` |
| `/workspaces/{workspaceId}/albums/{albumId}` | 单个相册的名称、活动日期、描述 |
| `/workspaces/{workspaceId}/photos` | 照片列表，数组字段为 `photos`。可用 `albumId` 限定相册 |
| `/workspaces/{workspaceId}/search` | 按必填参数 `q` 检索照片。可叠加 `albumId` |
| `/workspaces/{workspaceId}/photos/{photoId}` | 单张照片元数据和下载路径 |
| `/workspaces/{workspaceId}/photos/{photoId}/download` | 再次核对权限并返回原图字节，单张上限 512 MiB |

列表按 ID 递增。第一页省略 `after`，每页默认 50 条，可传 `limit=1` 至 `100`。下一页保持筛选条件，把上次的 `nextCursor` 原样传给 `after`。值为 `null` 时结束。分页游标只表示位置。同步删除和撤权信息时应按完整列表定期核对。

搜索支持最多 100 个字符、6 个空白分隔的关键词。各词都要命中，可以分别出现在相册名称、描述、标签和照片标题、描述、标签里。比如相册叫“社团活动”，照片标题含“合影”，检索“社团 合影”就会返回该照片。当前采用文字匹配，不调用人脸识别或向量检索。请对查询参数做 URL 编码。

```json
{"photos":[{"id":178,"albumId":85,"albumName":"社团活动","title":"社团合影","description":null,"tags":["合影"],"captureDate":"2026-09-14","downloadPath":"/api/integrations/library/v1/workspaces/12/photos/178/download"}],"nextCursor":null}
```

## 数据范围与错误处理

- 仅提供空间自有照片，排除私有相册、跨组共享副本、视频和标注禁止外发或需脱敏的原图。返回的描述与标签会经过筛选。接口不提供人脸档案、存储密钥和底层对象路径。
- `downloadPath` 从站点根目录开始，仍需同一服务授权。值为 `null` 时跳过下载。原图可能包含拍摄信息，调用方应按授权用途保管。撤权会阻止后续读取，无法收回已下载副本。
- `400` 请检查参数，`401` 请核对服务凭据、受众、主体 ID 与服务出口 IP，`403` 请核对网关范围，`404` 表示接口未启用、对象不可用或不在授权范围，`405` 表示方法不受支持。
- 每个调用服务合计每分钟最多 120 次请求。收到 `429` 请按 `Retry-After` 指示的秒数等待。遇到 `502`、`503` 或连接中断，丢弃未完成文件，有限次退避重试。

## 传输核对

通过受信网关进入图库接口的请求会获得 `X-MaMage-Request-Id`。调用方请将它和本方导入编号、收到的文件字节数、SHA-256、保存结果一起记录，便于双方按请求核对。相同文件的两次下载会有不同的请求编号。下载中断后即使 HTTP 状态为 200 也要丢弃残缺文件。

超级管理员在「运行状态 → 图库传输日志」可以查看本组织最近 90 天内最新 20 条原图下载记录，支持按 MaMage 照片编号筛选。展开面板才查询。未确认归属的请求不在这里显示。

运维可在 API 容器内查询。默认返回最近 24 小时的下载，时间使用 UTC，支持带时区的起止时间。指定请求编号可跨日期定位。

```sh
node scripts/library_audit.js --photo 178
node scripts/library_audit.js --all --from 2026-12-29T00:00:00+08:00 --to 2026-12-30T00:00:00+08:00
node scripts/library_audit.js --request "$REQUEST_ID"
```

- `completed` 表示服务端完成发送。下载的摘要根据本次文件流计算，不能用来断言对方已经保存。中断和失败仅保留已处理的文件字节数，未完成记录 `started` 的最终状态未知。
- `--all` 包括身份核对、列表、搜索和拒绝等请求。来源 IP 取自受信网关，服务名称和客户端 ID 在认证通过后才填写。记录中不保存令牌、搜索内容、文件路径或照片数据。
- 从上线时开始记录。保留窗口为 90 天，收到请求后分批清理过期记录。写库失败会在服务日志输出受限字段，检索 `[library-audit]` 排查。网关拦截、外部系统自身上传及绕过此接口的操作不在本日志内。
