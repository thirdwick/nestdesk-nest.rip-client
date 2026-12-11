import json
import os
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import Request, urlopen


ROOT = Path(__file__).resolve().parent
ALLOWED_HOSTS = {"nest.rip", "beta.nest.rip"}
FORWARDED_REQUEST_HEADERS = ("Authorization", "Accept", "Content-Type")
FORWARDED_RESPONSE_HEADERS = (
    "Content-Type",
    "X-RateLimit-Limit",
    "X-RateLimit-Remaining",
    "X-RateLimit-Reset",
    "Retry-After",
)


def load_api_servers():
    spec_path = ROOT / "nestrip-api.json"
    with spec_path.open(encoding="utf-8") as spec_file:
        spec = json.load(spec_file)

    servers = {}
    for server in spec.get("servers", []):
        parsed = urlsplit(server.get("url", ""))
        if parsed.scheme != "https" or parsed.hostname not in ALLOWED_HOSTS:
            continue
        key = "beta" if "beta" in server.get("description", "").lower() else "production"
        servers[key] = server["url"].rstrip("/")

    if "production" not in servers or "beta" not in servers:
        raise ValueError("nestrip-api.json must define the production and beta nest.rip API servers.")
    return servers


API_SERVERS = load_api_servers()


class NestDeskHandler(SimpleHTTPRequestHandler):
    server_version = "NestDeskLocal/1.0"

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(ROOT), **kwargs)

    def do_GET(self):
        if self.path.startswith("/api-proxy/"):
            self.proxy_api_request()
        else:
            super().do_GET()

    def do_POST(self):
        if urlsplit(self.path).path == "/oauth/exchange":
            self.send_json_error(
                503,
                "OAuth code exchange is configured for the deployed HTTPS Cloudflare Worker. "
                "Use the deployed HTTPS app URL registered as the OAuth redirect URI.",
            )
        else:
            self.proxy_api_request()

    def do_PUT(self):
        self.proxy_api_request()

    def do_PATCH(self):
        self.proxy_api_request()

    def do_DELETE(self):
        self.proxy_api_request()

    def log_message(self, _format, *_args):
        return

    def send_json_error(self, status, message):
        body = json.dumps({"message": message}).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def proxy_api_request(self):
        host = (self.headers.get("Host") or "").split(":", 1)[0].strip("[]").lower()
        if host not in {"localhost", "127.0.0.1"}:
            self.send_json_error(403, "The local API proxy only accepts requests addressed to localhost.")
            return

        parsed = urlsplit(self.path)
        prefix = "/api-proxy/"
        if not parsed.path.startswith(prefix):
            self.send_json_error(404, "Unknown local API proxy route.")
            return

        proxy_target = parsed.path[len(prefix):]
        environment, separator, api_path = proxy_target.partition("/")
        server = API_SERVERS.get(environment)
        if server is None:
            self.send_json_error(404, "Unknown API environment.")
            return

        upstream_url = f"{server}/{api_path if separator else ''}"
        if parsed.query:
            upstream_url = f"{upstream_url}?{parsed.query}"

        request_headers = {
            name: self.headers[name]
            for name in FORWARDED_REQUEST_HEADERS
            if self.headers.get(name)
        }
        content_length = int(self.headers.get("Content-Length", "0"))
        body = self.rfile.read(content_length) if content_length else None
        upstream_request = Request(
            upstream_url,
            data=body,
            headers=request_headers,
            method=self.command,
        )

        try:
            with urlopen(upstream_request, timeout=120) as upstream_response:
                status = upstream_response.status
                response_body = upstream_response.read()
                response_headers = upstream_response.headers
        except HTTPError as error:
            status = error.code
            response_body = error.read()
            response_headers = error.headers
        except (URLError, TimeoutError, OSError) as error:
            reason = getattr(error, "reason", error)
            self.send_json_error(502, f"The nest.rip API request failed: {reason}")
            return

        self.send_response(status)
        for name in FORWARDED_RESPONSE_HEADERS:
            value = response_headers.get(name)
            if value:
                self.send_header(name, value)
        self.send_header("Content-Length", str(len(response_body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        if response_body:
            self.wfile.write(response_body)


def main():
    port = int(os.environ.get("PORT", "8000"))
    if not 1 <= port <= 65535:
        raise ValueError("PORT must be between 1 and 65535.")

    server = ThreadingHTTPServer(("127.0.0.1", port), NestDeskHandler)
    print(f"Nest Desk is available at http://127.0.0.1:{port}/")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
