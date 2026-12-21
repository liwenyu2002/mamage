"""Linux integration check, no root, real Nginx + OpenSSL, ephemeral localhost only."""
import http.client
import json
import os
from pathlib import Path
import socket
import ssl
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, HTTPServer

ROOT = Path(__file__).resolve().parents[1]
GATEWAY = ROOT / "deploy/nginx"
CLIENT = ROOT / "docs/integrations/library/example.py"
PREFIX = "/api/integrations/library/v1/"
HOST = "127.0.0.1"


class Upstream(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        self.server.requests.append((self.path, self.headers))
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps({"status": "ok"}).encode("ascii"))


def run(directory, api):
    issue = (GATEWAY / "library-certificate.sh").read_text().replace("ip=10.1.131.37", "ip=" + HOST)
    for action in ("init", "renew"):
        subprocess.run(["bash", "-c", issue, "issue", action], cwd=directory, check=True)
    for name in ("ca.key", "server.key"):
        assert not (directory.joinpath(name).stat().st_mode & 0o077)
    ca = directory / "ca.crt"
    ctx = ssl.create_default_context(cafile=str(ca))
    with socket.socket() as sock:
        sock.bind((HOST, 0))
        port = sock.getsockname()[1]
    site = (GATEWAY / "library-service.conf.example").read_text()
    site = site.replace("MAMAGE_GATEWAY_IP:8443", f"{HOST}:{port}").replace("MAMAGE_GATEWAY_IP", HOST)
    site = site.replace("MAMAGE_API_CLUSTER_IP:8080", f"{HOST}:{api.server_port}").replace("MAMAGE_PEER_IP", HOST)
    site = site.replace("/etc/mamage-library-tls", str(directory)).replace("/var/log/nginx/", str(directory) + "/")
    header = """daemon off;
worker_processes 1;
pid nginx.pid;
error_log stderr;
events {}
http {
access_log off;
client_body_temp_path client;
proxy_temp_path proxy;
fastcgi_temp_path fastcgi;
uwsgi_temp_path uwsgi;
scgi_temp_path scgi;
"""
    config = directory / "nginx.conf"
    config.write_text(header + site + "\n}\n")
    proc = subprocess.Popen(["nginx", "-e", "stderr", "-p", str(directory), "-c", str(config)])

    def send(path, method="GET", source=HOST):
        conn = http.client.HTTPSConnection(HOST, port, context=ctx, source_address=(source, 0), timeout=3)
        try:
            conn.request(method, path, headers={"X-MaMage-Client-IP": "10.0.0.3", "Cookie": "ignore",
                                                "X-Forwarded-For": "10.0.0.5", "Authorization": "Bearer fixture"})
            with conn.getresponse() as res:
                res.read()
                return res.status
        finally:
            conn.close()

    try:
        for _ in range(60):
            if proc.poll() is not None:
                raise RuntimeError("Nginx failed to start")
            try:
                status = send("/healthz")
                break
            except ConnectionRefusedError:
                time.sleep(0.05)
        else:
            raise TimeoutError("TLS listener not ready")
        assert status == 200 and api.requests[-1][0] == "/api/health/live"
        assert not api.requests[-1][1].get("Authorization")
        env = dict(os.environ, MAMAGE_CA_FILE=str(ca), MAMAGE_ORIGIN=f"https://{HOST}:{port}")
        subprocess.run([sys.executable, CLIENT, "--health"], env=env, check=True, timeout=15)
        assert send(PREFIX + "identity") == 200
        path, headers = api.requests[-1]
        assert path == PREFIX + "identity"
        assert headers.get("Authorization") == "Bearer fixture"
        assert headers.get_all("X-MaMage-Client-IP") == [HOST]
        assert not headers.get("Cookie") and not headers.get("X-Forwarded-For")
        count = len(api.requests)
        assert send(PREFIX + "identity", source="127.0.0.2") == 403
        assert send("/healthz", source="127.0.0.2") == 403
        assert send(PREFIX + "identity", "POST") == 405
        assert send(PREFIX + "identity", "HEAD") == 405
        assert send("/api/users") == 404
        assert len(api.requests) == count
        print("TLS, source ACL, scoped proxy headers, routes and GET restrictions passed")
    finally:
        if proc.poll() is None:
            proc.terminate()
        proc.wait(timeout=5)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as folder, HTTPServer((HOST, 0), Upstream) as backend:
        backend.requests = []
        threading.Thread(target=backend.serve_forever, daemon=True).start()
        try:
            run(Path(folder), backend)
        finally:
            backend.shutdown()
