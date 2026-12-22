# MaMage 与 PhotoStory 双向只读联调

两个后端各用自己的客户端凭据，向学校 Keycloak 换取短期访问令牌。双方只需交换客户端 ID、服务账号主体 ID、受众及网络入口信息。请勿转发客户端密钥、访问令牌、个人登录凭据或整份环境配置。

| 发起方 | 接收方 | 服务客户端 ID | 默认令牌受众 | 验收请求 | 成功身份 |
| --- | --- | --- | --- | --- | --- |
| MaMage | PhotoStory | `mamage` | `story-api` | `GET /api/v1/auth/user` | `svc:mamage` |
| PhotoStory | MaMage | `<实际客户端 ID>` | `mamage-library` | `GET /api/integrations/library/v1/identity` | `svc:<实际客户端 ID>` |

## 1. SSO 管理员

在学校统一认证的 realm 中确认两个客户端的 Client authentication 和 Service accounts roles 已开启。核实 PhotoStory 实际用于后台调用的客户端 ID，分别提供两个服务账号的稳定主体 ID（令牌中的 `sub`），与普通用户账号区分。请按表中方向为服务账号发放包含目标受众的访问令牌，可使用仅分配给相应服务账号的客户端角色和 Audience Resolve 映射。不要为普通登录用户授予服务权限。参见 [Keycloak 服务账号说明](https://www.keycloak.org/docs/latest/server_admin/index.html#_service_accounts)。

### 学校默认受众的兼容配置

如果学校只签发 `aud=account` 的服务令牌，双方可在确认服务主体后分别启用以下设置。默认关闭。只接受唯一受众为 `account` 的兼容令牌，或含表中目标受众的正常令牌。缺失受众和仅包含其他服务受众的令牌仍会被拒绝。

- PhotoStory 调用 MaMage 时，将 `MAMAGE_LIBRARY_ACCOUNT_AZP` 设为下方服务登记中的客户端 ID。该登记必须绑定一个固定的校内 IPv4 和服务账号 `sub`。签名、签发方、有效期、令牌类型、入口和读权限仍会校验。
- MaMage 调用 PhotoStory 时，将 `MAMAGE_PHOTOSTORY_ACCOUNT_SUB` 设为 **MaMage 自己** 的服务账号主体 ID。检查脚本只接受本客户端向学校 SSO 新申请的机器令牌，且只向固定的 PhotoStory 身份接口发起 GET。
- 排查联调时可设置 `MAMAGE_LIBRARY_IDENTITY_LOGS=1`。图库身份接口会记录状态码和固定类别，例如 `audience`、`client`、`subject`、`peer` 或 `matched`，不写入令牌或主体值。

兼容期间，服务令牌本身不能证明目标 API。双方完成专用受众映射并验证新令牌后，移除对应的兼容配置，更新 API 实例，再按下文验收。

## 2. MaMage 访问 PhotoStory

PhotoStory 核对 `KEYCLOAK_RS_ALLOWED_AZP=mamage`。确认受众映射后，设置 `KEYCLOAK_RS_REQUIRED_AUDIENCE=story-api`，并建议在接收端同时核对 `mamage` 的服务账号主体 ID。

完整发布后，在已注入自身 OIDC 配置的 MaMage API 容器内执行 `node scripts/check_photostory.js`。该命令用 `client_credentials` 申请令牌，验签并核对签发方、有效期、客户端和受众，只访问 [PhotoStory 身份接口](https://story.lab.bza.edu.cn/api/v1/auth/user)。只有返回 200、ID 为 0、服务身份正确且无管理员权限才通过。

## 3. PhotoStory 访问 MaMage

PhotoStory 在已登记的后端主机上解压接入包，核对所附 CA 证书的 SHA-256 指纹，在解压目录运行 `sh check-mamage.sh`。该命令只检查 `https://10.1.131.37:8443/healthz`，无需配置密钥。不要关闭证书校验或修改系统信任链。

MaMage 按[开通流程](library-service-setup.md)配置校内 HTTPS 网关和以下授权。先核实网关观察到的实际出口。确认主体 ID 前保留图库授权关闭状态。普通网站的 HTTP 地址只用于查阅文档。

```json
[{
  "name": "photostory",
  "keycloak": { "azp": "<实际客户端 ID>", "sub": "<由 SSO 管理员确认>" },
  "peers": "<获批的出口 IPv4>",
  "workspaces": "*"
}]
```

PhotoStory 后端使用自己的 `OIDC_ISSUER`、`OIDC_CLIENT_ID`、`OIDC_CLIENT_SECRET`。设置 `MAMAGE_ORIGIN=https://10.1.131.37:8443` 和 `MAMAGE_CA_FILE`（图库 CA 公共证书的绝对路径）。接入包的脚本会为 [Python 示例](integrations/library/example.py) 自动指定图库地址和证书路径。第一条命令仅检查身份。通过后，用获准的样例替换后续命令中的 ID 和关键词。

```sh
sh check-mamage.sh --keycloak --identity
sh check-mamage.sh --keycloak
sh check-mamage.sh --keycloak --workspace 12
sh check-mamage.sh --keycloak --workspace 12 --query "社团 合影"
sh check-mamage.sh --keycloak --workspace 12 --download 178
```

## 验收和排障

- 两端都应返回表中的服务身份，且无管理员权限。联调记录只保留时间、方向、状态码和服务名。未携带令牌时的 401 只能证明匿名访问被拒绝。
- SSO 阶段拒绝授权时先检查服务账号开关和客户端配置。验签阶段失败时核对签发方、受众映射和时间。下游 401 时核对实际调用身份和网关出口。不要将令牌或密钥贴进工单。
- 用已批准样例验证相册、照片、搜索和下载。全部工作空间授权覆盖未来新增的未归档工作空间。私有相册、跨组共享副本、限制外发的内容和视频仍受排除规则约束。详见[接口说明](integrations/library/README.md)。
