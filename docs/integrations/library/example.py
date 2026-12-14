"""Read-only MaMage client. Uses only the Python 3 standard library."""
import argparse
import json
import os
import shutil
import ssl
import tempfile
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode, urlsplit
from urllib.request import HTTPRedirectHandler, HTTPSHandler, Request, build_opener

PREFIX = "/api/integrations/library/v1"


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def positive(value):
    number = int(value)
    if number < 1:
        raise argparse.ArgumentTypeError("需要正整数 ID")
    return number


def main():
    parser = argparse.ArgumentParser(description="列出 MaMage 工作空间、相册或照片，或下载一张照片")
    parser.add_argument("--workspace", type=positive)
    parser.add_argument("--album", type=positive)
    parser.add_argument("--query")
    parser.add_argument("--download", type=positive, metavar="PHOTO_ID")
    args = parser.parse_args()
    origin = os.environ.get("MAMAGE_ORIGIN", "").rstrip("/")
    key = os.environ.get("MAMAGE_API_KEY", "")
    server = urlsplit(origin)
    if (not key or not server.hostname or server.username or server.password
            or server.path or server.query or server.fragment or server.scheme != "https"):
        parser.error("请配置 MAMAGE_API_KEY 和受信任的 HTTPS 站点根地址 MAMAGE_ORIGIN")
    if not args.workspace and (args.album or args.query is not None or args.download):
        parser.error("请先指定 --workspace")
    if args.download and (args.album or args.query is not None):
        parser.error("--download 只与 --workspace 一起使用")

    context = ssl.create_default_context(cafile=os.environ.get("SSL_CERT_FILE") or None)
    opener = build_opener(NoRedirect(), HTTPSHandler(context=context))

    def get(path, params):
        url = origin + PREFIX + path + ("?" + urlencode(params) if params else "")
        return opener.open(Request(url, headers={"Authorization": "Bearer " + key}), timeout=45)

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
