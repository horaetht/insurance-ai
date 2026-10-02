"""URL canonicalisation and the official-domain allowlist shared by fetchers and parsers."""
from urllib.parse import parse_qsl, quote, unquote, urlencode, urljoin, urlsplit, urlunsplit

# Exact hosts only: subdomains and look-alikes (manulife.com.hk.example) are not official sources here.
MANULIFE_HK_HOSTS = frozenset({"www.manulife.com.hk", "manulife.com.hk"})

_TRACKING_PARAMS = frozenset({"gclid", "fbclid", "msclkid", "_ga", "_gl"})
_PATH_SAFE = "/:@!$&'()*+,;=-._~"


def canonicalize(url, base=None):
    """Return a canonical absolute https/http URL, or None for links that are not web pages.

    Resolves relative links, lower-cases the host, upgrades http to https, drops userinfo, default
    ports, fragments and tracking parameters, sorts the query and normalises percent-encoding so
    `/a b.pdf`, `/a%20b.pdf` and `/a%20b.pdf#p2` dedupe to one URL. Path case is preserved.
    """
    if not isinstance(url, str) or not url.strip():
        return None
    try:
        parts = urlsplit(urljoin(base, url.strip()) if base else url.strip())
        port = parts.port
    except ValueError:
        return None
    if parts.scheme.lower() not in ("http", "https") or not parts.hostname:
        return None
    host = parts.hostname.rstrip(".").lower()
    netloc = host if port in (None, 80, 443) else f"{host}:{port}"
    path = quote(unquote(parts.path or "/"), safe=_PATH_SAFE)
    query = urlencode(sorted(
        (key, value) for key, value in parse_qsl(parts.query, keep_blank_values=True)
        if not key.lower().startswith("utm_") and key.lower() not in _TRACKING_PARAMS
    ))
    return urlunsplit(("https", netloc, path, query, ""))


def is_allowed(url, hosts=MANULIFE_HK_HOSTS):
    """True only for https URLs on an allowlisted host."""
    try:
        parts = urlsplit(url)
    except ValueError:
        return False
    return parts.scheme == "https" and (parts.hostname or "").rstrip(".").lower() in hosts
