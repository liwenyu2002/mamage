# 校内图库只读 API 的开通和撤销

对接时直接提供 MaMage 网站的 `/docs/library` 链接。此页仅展示静态示例，可独立于 API 网关使用。页面由 OpenAPI 定义随前端构建生成，需要离线单文件时，在仓库根目录运行 `node apps/web/api-docs/render.cjs > MaMage-API.html`。真实的校内 API 根地址仍由管理员提供。

[交付给调用方的文档与示例](integrations/library/README.md)和 [OpenAPI 文件](integrations/library/openapi.yaml) 位于同一目录。这里仅说明管理员操作。默认没有授权服务，普通网站代理拒绝访问这组接口。无需新增数据库表。

## 1. 确认授权

登记调用服务名、固定的校内出口 IPv4、工作空间 ID 范围和负责人。每项授权选用一种凭据。

- **Keycloak 服务账号**。请 SSO 管理员确认客户端 ID、服务账号主体 ID 和令牌受众。参见 [PhotoStory 双向联调](photostory-interoperability.md)。无需交付客户端密钥或访问令牌。
- **独立服务密钥**。由调用方的密钥管理系统生成高熵随机值，建议 32 个随机字节编码为不带填充的 Base64URL。服务端接受 32 到 128 个英文字母、数字、下划线或连字符。调用方只把密钥字符串的 SHA-256 小写十六进制摘要和接入信息交给管理员，计算摘要时不要加入换行。

## 2. 配置 API 服务

通过现有的 Kubernetes Secret 注入以下变量。学校环境的 API Deployment 已通过 envFrom 引用 existingSecret。下面全部是示例，没有实际授权效果。

- `MAMAGE_LIBRARY_GATEWAY` 填 API 进程看到的校内专用反向代理直连 IPv4。确认是受控入口，不使用共享客户端 NAT 地址。
- `MAMAGE_LIBRARY_SERVICES` 填 JSON 数组字符串。服务名须唯一，每项只能填写 `keycloak` 或 `tokenSha256`。客户端 ID、主体 ID 和密钥摘要各自不能重复。来源 peers 只允许 10.0.0.0/8 范围内的 IPv4 或 CIDR，多条用英文逗号分隔。优先使用单个出口 IP。
- 使用 Keycloak 时，`OIDC_ISSUER` 必须为受信任的 HTTPS realm。服务只从该 realm 获取发现文档和签名公钥。默认核对 RS256 签名、签发方、有效期、Bearer 类型和受众 `mamage-library` 后，再精确匹配 `azp` 和 `sub`。用户会话不能代替服务认证。签名密钥缓存 60 秒。
- 仅在双方约定兼容默认受众时设置 `MAMAGE_LIBRARY_ACCOUNT_AZP`。它必须匹配授权列表中一个服务的 `keycloak.azp`，该服务的 `peers` 必须是单个 IPv4。撤销此服务时同步移除此变量。参见 [PhotoStory 兼容配置和诊断](photostory-interoperability.md)。

```json
[
  {
    "name": "catalog",
    "keycloak": { "azp": "catalog-service", "sub": "<向 SSO 管理员确认服务账号的主体 ID>" },
    "peers": "10.20.30.41",
    "workspaces": [12]
  },
  {
    "name": "newsdesk",
    "tokenSha256": "<替换为该服务的64位小写十六进制摘要>",
    "peers": "10.20.30.40",
    "workspaces": [12, 18]
  }
]
```

授权所有工作空间时显式设置 `"workspaces": "*"`。此设置跨组织，而且会包含未来新增的未归档工作空间。空数组、缺失范围、未知配置项和错误摘要均无效。全空间授权同样排除个人受限相册、共享副本及原图限制标记。服务使用独立授权，不继承个人账户。

两个变量均为空时接口关闭。对于启用容器配置校验的环境，配置不完整会在启动时被拒绝。每个服务每分钟限 120 次，分布式部署使用既有的共享限流存储。访问记录仅包含调用服务名、路由模板、工作空间 ID 和响应状态。查询不修改图库数据。

## 3. 配置专用网关并验收

学校节点的 [专用 Nginx 配置](../deploy/nginx/library-service.conf.example) 只绑定 `10.1.131.37:8443`，上游为同节点 K3s 的 API ClusterIP。来源限定为 经过确认的 PhotoStory 后端出口 IPv4。网关根据实际来源重设地址头，丢弃 Cookie 和调用方提交的转发头。普通网站入口继续拒绝图库服务请求。

完成整版发布后，从服务器上该提交的已验证源码目录运行 `sudo bash deploy/nginx/install-school-library.sh "$STORY_IP"`，其中 `STORY_IP` 是获批的调用方出口 IPv4。初次安装前确认目标端口空闲、UFW 已启用且不存在更宽的放行规则。脚本读取 Service IP，生成专用证书，验证配置、平滑重载 Nginx，并验证非授权来源返回 403 后才添加单一来源防火墙规则。更换 API Service IP 时从当前已验证版本重跑安装脚本。此入口和服务授权可独立撤销。

- 只交付 `/etc/mamage-library-tls/ca.crt` 公共证书，核对安装时输出的 SHA-256 指纹。签发私钥和服务器私钥由节点 root 保管。不要全局安装 CA。服务端证书有效期一年，`mamage-library-renew.timer` 每周检查，剩余不足 30 天时续签。CA 有效期五年，需提前安排更换和双方信任迁移。
- 调用方在允许的服务器上用接入包的 `sh check-mamage.sh` 验证 `GET /healthz`。这个请求只返回后端存活状态。再通过 `--keycloak --identity` 单独核对授权。未开通服务时图库接口仍返回 404。
- 如需关闭入口，先执行 `sudo ufw delete allow in on "$IFACE" proto tcp from "$STORY_IP" to 10.1.131.37 port 8443`（如网卡发生变化请按实际规则删除），停用 `mamage-library-renew.timer`，移出 `/etc/nginx/conf.d/mamage-library.conf`，执行 `sudo nginx -t && sudo systemctl reload nginx`。保持站点 80 端口原配置不变。

按[完整发布流程](deployment.md)发布，校验网关配置后启用入口。将站点根地址告知调用方。用实际获批的调用服务核对工作空间列表和已批准样例，检查限域访问与下载，根据接入协议处理调用方缓存。Swagger 的示例域名仅作占位，请在校内工具内替换。

## 4. 调整和撤权

更新授权列表可收窄访问范围。独立密钥轮换时替换对应服务的摘要。Keycloak 客户端密钥由各自服务在 SSO 侧轮换，若服务账号重建，须重新核对主体 ID。停用某个服务时删除它的配置项。若停用最后一个服务，同时移除两个图库变量和专用网关入口，保留用户登录配置。环境变量由进程启动时读取，配置变更后需完成 API 实例滚动更新并验证旧授权已经失效。紧急停用可先在网关关闭该服务来源。已下载的原图需要调用方另行处理。

本地回归使用 `npm run test:workspace:isolated -- test_library_service`，使用临时数据库和内存媒体，不需要真实地址、密钥或照片。
