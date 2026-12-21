"""Read-only MaMage client. Uses only the Python 3 standard library."""
import argparse
import json
import os
import re
import shutil
import ssl
import tempfile
import time
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode, urlsplit
from urllib.request import HTTPRedirectHandler, HTTPSHandler, ProxyHandler, Request, build_opener

PREFIX = "/api/integrations/library/v1"


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def positive(value):
    number = int(value)
    if number < 1:
        raise argparse.ArgumentTypeError("需要正整数 ID")
    return number


def service_token(opener, expected_client):
    issuer = os.environ.get("OIDC_ISSUER", "").rstrip("/")
    secret = os.environ.get("OIDC_CLIENT_SECRET")
    if (not secret or not expected_client or
            not re.fullmatch(r"https://[A-Za-z0-9.-]+(?::[0-9]+)?/realms/[\w.-]+", issuer)):
        raise SystemExit("请配置受信任的 HTTPS OIDC_ISSUER、OIDC_CLIENT_ID 和 OIDC_CLIENT_SECRET")
    body = urlencode({"grant_type": "client_credentials", "client_id": expected_client,
                      "client_secret": secret}).encode("ascii")
    request = Request(issuer + "/protocol/openid-connect/token", data=body,
                      headers={"Accept": "application/json"})
    started = time.monotonic()
    try:
        with opener.open(request, timeout=10) as response:
            data = json.loads(response.read(65537))
    except HTTPError as error:
        raise SystemExit(f"Keycloak 签发失败，HTTP {error.code}") from None
    except ValueError:
        raise SystemExit("Keycloak 响应无效") from None
    if (not isinstance(data, dict) or str(data.get("token_type")).lower() != "bearer"
            or not isinstance(data.get("access_token"), str)
            or not re.fullmatch(r"[\w-]+\.[\w-]+\.[\w-]+", data["access_token"], re.ASCII)
            or type(data.get("expires_in")) is not int or data["expires_in"] <= 0):
        raise SystemExit("未收到有效的服务访问令牌")
    return data["access_token"], started + max(0, data["expires_in"] - 30)


def main():
    parser = argparse.ArgumentParser(description="列出 MaMage 工作空间、相册或照片，或下载一张照片")
    parser.add_argument("--health", action="store_true", help="只检查图库网关 HTTPS 和后端可用性，无需凭据")
    parser.add_argument("--keycloak", action="store_true", help="用本服务的 Keycloak 客户端凭据获取短期令牌")
    parser.add_argument("--identity", action="store_true", help="仅核对只读服务身份")
    parser.add_argument("--workspace", type=positive)
    parser.add_argument("--album", type=positive)
    parser.add_argument("--query")
    parser.add_argument("--download", type=positive, metavar="PHOTO_ID")
    args = parser.parse_args()
    origin = os.environ.get("MAMAGE_ORIGIN", "").rstrip("/")
    key = None if args.keycloak else os.environ.get("MAMAGE_API_KEY", "")
    client_id = os.environ.get("OIDC_CLIENT_ID")
    refresh_at = 0
    server = urlsplit(origin)
    if (not server.hostname or server.username or server.password
            or server.path or server.query or server.fragment or server.scheme != "https"):
        parser.error("请配置受信任的 HTTPS 站点根地址 MAMAGE_ORIGIN")
    if args.health and (args.keycloak or args.identity or args.workspace):
        parser.error("--health 请单独使用")
    if not args.health and not args.keycloak and not key:
        parser.error("请配置 MAMAGE_API_KEY 或使用 --keycloak")
    if args.identity and args.workspace:
        parser.error("--identity 单独使用，不指定工作空间")
    if not args.workspace and (args.album or args.query is not None or args.download):
        parser.error("请先指定 --workspace")
    if args.download and (args.album or args.query is not None):
        parser.error("--download 只与 --workspace 一起使用")

    # Apply the private CA to the gallery only, never to the SSO token endpoint.
    context = ssl.create_default_context(cafile=os.environ.get("MAMAGE_CA_FILE") or None)
    opener = build_opener(NoRedirect(), ProxyHandler({}), HTTPSHandler(context=context))
    if args.health:
        with opener.open(origin + "/healthz", timeout=10) as response:
            if response.status != 200 or json.load(response) != {"status": "ok"}:
                raise SystemExit("图库网关响应异常")
        print("MaMage HTTPS 和后端检查通过，尚未验证服务身份")
        return
    if args.keycloak:
        sso = build_opener(NoRedirect(), HTTPSHandler(context=ssl.create_default_context()))

    def get(path, params):
        nonlocal key, refresh_at
        if args.keycloak and (not key or time.monotonic() >= refresh_at):
            key, refresh_at = service_token(sso, client_id)
        url = origin + PREFIX + path + ("?" + urlencode(params) if params else "")
        return opener.open(Request(url, headers={"Authorization": "Bearer " + key}), timeout=45)

    if args.identity:
        with get("/identity", {}) as response:
            if response.status != 200:
                raise SystemExit(f"身份接口状态异常，HTTP {response.status}")
            identity = json.load(response)
        if (not isinstance(identity, dict) or identity.get("is_service_account") is not True
                or not isinstance(identity.get("name"), str) or not identity["name"].startswith("svc:")
                or identity.get("isAdmin") is not False or identity.get("readOnly") is not True
                or (args.keycloak and (identity.get("service_account_azp") != client_id
                                       or identity.get("name") != "svc:" + client_id))):
            raise SystemExit("身份或权限与预期不符")
        print(json.dumps({"status": 200, "name": identity["name"], "readOnly": True, "isAdmin": False}))
        return

    workspace = "/workspaces/" + str(args.workspace)
    if args.download:
        with get(workspace + "/photos/" + str(args.download) + "/download", {}) as response:
            if not response.headers.get_content_type().startswith("image/"):
                raise SystemExit("返回内容不是图片")
            filename = Path(response.headers.get_filename() or "photo.bin").name
            with tempfile.TemporaryFile() as scratch:
                shutil.copyfileobj(response, scratch)
                expected = response.headers.get("Content-Length")
                if expected and scratch.tell() != int(expected):
                    raise SystemExit("下载不完整")
                scratch.seek(0)
                with open(filename, "xb") as target:
                    shutil.copyfileobj(scratch, target)
            print(filename)
        return

    params = {"limit": 50}
    if not args.workspace:
        path, field = "/workspaces", "workspaces"
    elif args.query is not None or args.album:
        field = "photos"
        if args.album:
            params["albumId"] = args.album
        if args.query is not None:
            params["q"] = args.query
        path = workspace + ("/search" if args.query is not None else "/photos")
    else:
        path, field = workspace + "/albums", "albums"
    while True:
        with get(path, params) as response:
            data = json.load(response)
        for item in data[field]:
            print(json.dumps(item, ensure_ascii=False))
        cursor = data["nextCursor"]
        if cursor is None:
            break
        if cursor <= params.get("after", 0):
            raise SystemExit("分页游标未前进")
        params["after"] = cursor


if __name__ == "__main__":
    try:
        main()
    except HTTPError as error:
        retry = error.headers.get("Retry-After")
        raise SystemExit(f"HTTP {error.code}" + (f"，{retry} 秒后重试" if retry else "")) from None
    except URLError:
        raise SystemExit("连接失败，请核对校内网络、服务地址和证书") from None
