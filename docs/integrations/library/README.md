# MaMage 校内服务接入指南

校内后端可以读取获授权的工作空间、相册和照片，按关键词查找照片并下载原图。接口只接受 GET。此指南和同目录的 [OpenAPI 3.0 文件](openapi.yaml)、[Python 示例](example.py) 可以一起交给接入方，不包含真实地址、工作空间授权清单或密钥。

## 首次调用

由 MaMage 管理员确认调用服务的出口 IP 和工作空间范围。服务开通后，向调用方的后端进程注入两个变量。

| 变量 | 内容 |
| --- | --- |
| `MAMAGE_ORIGIN` | 管理员提供的内网 HTTPS 站点根地址，不含路径。示例域名 `https://gallery.example.invalid` 需要替换 |
| `MAMAGE_API_KEY` | 当前服务独享的密钥。只在服务端使用，避免进入前端代码、URL、仓库或日志 |

每次请求均使用 `Authorization: Bearer <服务密钥>`。无需用户登录或填写来源地址。首次联调先列出工作空间。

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

在解压目录下运行。如果校内 HTTPS 使用专用证书颁发机构，可用 `SSL_CERT_FILE` 指向管理员提供的受信任 CA 证书文件（PEM 格式）。示例只依赖 Python 3 标准库，自动翻页，每行输出一条 JSON。下载命令把一张原图保存在当前目录，不覆盖同名文件。

```sh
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
- `400` 请检查参数，`401` 请核对密钥与服务出口 IP，`403` 请核对网关范围，`404` 表示接口未启用、对象不可用或不在授权范围，`405` 表示方法不受支持。
- 每个调用服务合计每分钟最多 120 次请求。收到 `429` 请按 `Retry-After` 指示的秒数等待。遇到 `502`、`503` 或连接中断，丢弃未完成文件，有限次退避重试。
