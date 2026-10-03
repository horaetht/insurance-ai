"""Polite HTML fetchers (and a guarded PDF download). They never raise for an unavailable page.

HttpFetcher: official hosts only (redirects included), robots.txt, User-Agent, timeout, minimum
interval between requests, bounded retry with backoff, size cap, and each canonical URL at most once
per run. It does not disguise itself as a browser: a blocked request (e.g. HTTP 403) is reported and
the run moves on.

OfflineFetcher: reads pages a person saved from a browser, listed in pages.json as
{"<page url>": "<file name>"}, so the parser can run when automated access is refused.
"""
import hashlib
import json
import time
from dataclasses import dataclass
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.request import HTTPRedirectHandler, Request, build_opener
from urllib.robotparser import RobotFileParser
from urllib.parse import urlsplit

from scripts.product_ingestion.urls import MANULIFE_HK_HOSTS, canonicalize, is_allowed

USER_AGENT = "InsuranceAI-CatalogDiscovery/0.1 (internal product catalog research; low request rate)"
RETRYABLE_STATUS = frozenset({429, 500, 502, 503, 504})


@dataclass(frozen=True)
class FetchResult:
    url: str
    status: int | None = None
    text: str | None = None
    error: str | None = None

    @property
    def ok(self):
        return self.error is None and self.text is not None


@dataclass(frozen=True)
class DownloadResult:
    url: str
    path: str | None = None
    sha256: str | None = None
    size: int | None = None
    status: int | None = None
    error: str | None = None

    @property
    def ok(self):
        return self.error is None


class TransportError(Exception):
    """Network failure or timeout (retryable)."""


class _AllowlistRedirect(HTTPRedirectHandler):
    def __init__(self, hosts):
        self.hosts = hosts

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        target = canonicalize(newurl, req.full_url)
        if not target or not is_allowed(target, self.hosts):
            raise HTTPError(req.full_url, code, "redirect_off_domain", headers, fp)
        return super().redirect_request(req, fp, code, msg, headers, target)


def urllib_transport(hosts):
    opener = build_opener(_AllowlistRedirect(hosts))

    def transport(url, headers, timeout, max_bytes):
        try:
            with opener.open(Request(url, headers=headers), timeout=timeout) as response:
                return response.status, dict(response.headers.items()), response.read(max_bytes + 1)
        except HTTPError as error:
            if error.msg == "redirect_off_domain":
                return None, {}, b"redirect_off_domain"
            return error.code, dict(error.headers.items()) if error.headers else {}, b""
        except (URLError, TimeoutError, OSError) as error:
            raise TransportError(type(error).__name__) from error

    return transport


def _charset(headers):
    content_type = next((value for key, value in headers.items() if key.lower() == "content-type"), "")
    for part in content_type.split(";")[1:]:
        key, _, value = part.strip().partition("=")
        if key.lower() == "charset" and value:
            return value.strip('"'), content_type
    return "utf-8", content_type


class HttpFetcher:
    def __init__(self, *, user_agent=USER_AGENT, timeout=20, min_interval=3.0, retries=2, max_bytes=5_000_000,
                 hosts=MANULIFE_HK_HOSTS, transport=None, sleep=time.sleep, monotonic=time.monotonic):
        self.user_agent = user_agent
        self.timeout = timeout
        self.min_interval = min_interval
        self.retries = retries
        self.max_bytes = max_bytes
        self.hosts = hosts
        self.transport = transport or urllib_transport(hosts)
        self.sleep = sleep
        self.monotonic = monotonic
        self.requests_made = 0
        self._last_request = None
        self._cache = {}
        self._robots = {}

    def _wait_turn(self):
        if self._last_request is not None:
            remaining = self._last_request + self.min_interval - self.monotonic()
            if remaining > 0:
                self.sleep(remaining)
        self._last_request = self.monotonic()

    def _request(self, url, accept, max_bytes=None):
        """Returns (status, headers, body) or (None, {}, error_code) after bounded retries."""
        headers = {"User-Agent": self.user_agent, "Accept": accept}
        max_bytes = max_bytes or self.max_bytes
        for attempt in range(self.retries + 1):
            if attempt:
                self.sleep(self.min_interval * 2 ** attempt)
            self._wait_turn()
            self.requests_made += 1
            try:
                status, response_headers, body = self.transport(url, headers, self.timeout, max_bytes)
            except TransportError as error:
                result = (None, {}, f"network_error:{error}")
                continue
            result = (status, response_headers, body)
            if status not in RETRYABLE_STATUS:
                break
        return result

    def _robots_allows(self, url):
        host = urlsplit(url).hostname
        if host not in self._robots:
            status, headers, body = self._request(f"https://{host}/robots.txt", "text/plain")
            parser = RobotFileParser()
            if status == 200:
                charset, _ = _charset(headers)
                parser.parse(body[: self.max_bytes].decode(charset, errors="replace").splitlines())
            elif status is not None and 400 <= status < 500 and status not in (401, 403, 429):
                parser.allow_all = True  # no robots.txt: crawling is not restricted
            else:
                parser.disallow_all = True  # blocked or unreachable: do not crawl (conservative)
            self._robots[host] = (parser, status)
        parser, status = self._robots[host]
        return parser.can_fetch(self.user_agent, url), status

    def get(self, url):
        canonical = canonicalize(url)
        if not canonical or not is_allowed(canonical, self.hosts):
            return FetchResult(url=url, error="off_domain")
        if canonical in self._cache:
            return self._cache[canonical]
        allowed, robots_status = self._robots_allows(canonical)
        if not allowed:
            reason = "robots_disallowed" if robots_status == 200 else f"robots_unavailable:{robots_status or 'network'}"
            result = FetchResult(url=canonical, status=robots_status, error=reason)
        else:
            result = self._page(canonical)
        self._cache[canonical] = result
        return result

    def _page(self, url):
        status, headers, body = self._request(url, "text/html")
        if status is None:
            return FetchResult(url=url, error=body if isinstance(body, str) else body.decode())
        if status != 200:
            return FetchResult(url=url, status=status, error=f"http_{status}")
        if len(body) > self.max_bytes:
            return FetchResult(url=url, status=status, error="too_large")
        charset, content_type = _charset(headers)
        if "html" not in content_type.lower():
            return FetchResult(url=url, status=status, error="not_html")
        try:
            return FetchResult(url=url, status=status, text=body.decode(charset, errors="replace"))
        except LookupError:
            return FetchResult(url=url, status=status, text=body.decode("utf-8", errors="replace"))

    def download_pdf(self, url, destination, max_bytes=100_000_000):
        """Download one official PDF to `destination` (atomic). Never overwrites a different existing file."""
        canonical = canonicalize(url)
        if not canonical or not is_allowed(canonical, self.hosts) or not url.startswith("https://"):
            return DownloadResult(url=url, error="off_domain")
        allowed, robots_status = self._robots_allows(canonical)
        if not allowed:
            return DownloadResult(url=canonical, status=robots_status, error="robots_disallowed")
        status, headers, body = self._request(canonical, "application/pdf", max_bytes)
        if status is None:
            return DownloadResult(url=canonical, error=body if isinstance(body, str) else body.decode())
        if status != 200:
            return DownloadResult(url=canonical, status=status, error=f"http_{status}")
        if not body:
            return DownloadResult(url=canonical, status=status, error="empty")
        if len(body) > max_bytes:
            return DownloadResult(url=canonical, status=status, error="too_large")
        _, content_type = _charset(headers)
        if not body.startswith(b"%PDF-"):
            return DownloadResult(url=canonical, status=status, error=f"not_pdf:{content_type or 'no content-type'}")
        digest = hashlib.sha256(body).hexdigest()
        destination = Path(destination)
        if destination.exists():
            existing = hashlib.sha256(destination.read_bytes()).hexdigest()
            if existing != digest:
                return DownloadResult(url=canonical, path=str(destination), sha256=digest, size=len(body), status=status,
                                      error=f"exists_with_different_content:{existing}")
        else:
            temporary = destination.with_suffix(destination.suffix + ".part")
            temporary.write_bytes(body)
            temporary.replace(destination)
        return DownloadResult(url=canonical, path=str(destination), sha256=digest, size=len(body), status=status)


class OfflineFetcher:
    def __init__(self, directory, hosts=MANULIFE_HK_HOSTS):
        self.directory = Path(directory).resolve()
        self.hosts = hosts
        mapping = json.loads((self.directory / "pages.json").read_text(encoding="utf-8"))
        self.pages = {canonicalize(url): name for url, name in mapping.items() if canonicalize(url)}
        self.requests_made = 0

    def get(self, url):
        canonical = canonicalize(url)
        if not canonical or not is_allowed(canonical, self.hosts):
            return FetchResult(url=url, error="off_domain")
        name = self.pages.get(canonical)
        if name is None:
            return FetchResult(url=canonical, error="not_saved")
        path = (self.directory / name).resolve()
        if self.directory not in path.parents or not path.is_file():
            return FetchResult(url=canonical, error="not_saved")
        self.requests_made += 1
        return FetchResult(url=canonical, status=200, text=path.read_bytes().decode("utf-8", errors="replace"))
