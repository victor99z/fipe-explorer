from __future__ import annotations

import logging
import re
from datetime import datetime, timezone, timedelta
from typing import Any, Dict, Optional, Tuple
from urllib.parse import parse_qs, urlsplit

import requests

from backend.core.config import settings

logger = logging.getLogger(__name__)

MAX_HTML_BYTES = 262_144
REQUEST_TIMEOUT_SECONDS = 8.0
DEFAULT_USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/131.0.0.0 Safari/537.36"
)

UNAVAILABLE_HTML_PATTERNS = (
    re.compile(r"a\s+p[aá]gina\s+n[aã]o\s+foi\s+encontrada", re.IGNORECASE),
    re.compile(r"p[aá]gina\s+n[aã]o\s+foi\s+encontrada", re.IGNORECASE),
    re.compile(r"n[aã]o\s+conseguimos\s+localizar\s+a\s+p[aá]gina", re.IGNORECASE),
    re.compile(r"n[aã]o\s+encontramos\s+o\s+an[uú]ncio", re.IGNORECASE),
    re.compile(r"an[uú]ncio\s+n[aã]o\s+encontrado", re.IGNORECASE),
    re.compile(r"o\s+an[uú]ncio\s+que\s+voc[eê]\s+procura\s+n[aã]o\s+existe", re.IGNORECASE),
    re.compile(
        r"o\s+an[uú]ncio\s+que\s+voc[eê]\s+procura\s+n[aã]o\s+est[aá]\s+mais\s+dispon[ií]vel",
        re.IGNORECASE,
    ),
    re.compile(r"que\s+pena[!,.]?\s*esse\s+an[uú]ncio\s+n[aã]o\s+existe", re.IGNORECASE),
    re.compile(
        r"este\s+an[uú]ncio\s+n[aã]o\s+est[aá]\s+mais\s+dispon[ií]vel",
        re.IGNORECASE,
    ),
    re.compile(
        r"este\s+an[uú]ncio\s+(?:foi\s+)?(?:removido|vendido|desativado|expirado|encerrado|finalizado)",
        re.IGNORECASE,
    ),
    re.compile(
        r"an[uú]ncio\s+(?:encerrado|expirado|indispon[ií]vel|finalizado|pausado|inativo|removido|desativado)",
        re.IGNORECASE,
    ),
    re.compile(
        r"ops[!,.]?\s*(?:este\s+an[uú]ncio\s+)?n[aã]o\s+est[aá]\s+mais\s+dispon[ií]vel",
        re.IGNORECASE,
    ),
    re.compile(r"ops[!,.]?\s*n[aã]o\s+encontramos", re.IGNORECASE),
    re.compile(r"ve[ií]culo\s+n[aã]o\s+encontrado", re.IGNORECASE),
    re.compile(r"este\s+ve[ií]culo\s+(?:j[aá]\s+foi\s+)?vendido", re.IGNORECASE),
    re.compile(r"ve[ií]culo\s+(?:j[aá]\s+foi\s+)?vendido", re.IGNORECASE),
    re.compile(
        r"<title>[^<]*(?:404|p[aá]gina\s+n[aã]o\s+(?:foi\s+)?encontrada|an[uú]ncio\s+n[aã]o\s+encontrado)[^<]*</title>",
        re.IGNORECASE,
    ),
    re.compile(
        r'"(?:listing_?status|ad_?status|status)"\s*:\s*"(?:inactive|deleted|expired|sold|removed)"',
        re.IGNORECASE,
    ),
    re.compile(r'"(?:isExpired|is_expired|expired)"\s*:\s*true', re.IGNORECASE),
    re.compile(r'"(?:isActive|is_active|available)"\s*:\s*false', re.IGNORECASE),
    re.compile(r'"sold"\s*:\s*true', re.IGNORECASE),
)

CHALLENGE_HTML_PATTERNS = (
    re.compile(r"cf-browser-verification", re.IGNORECASE),
    re.compile(r"cf-challenge", re.IGNORECASE),
    re.compile(r"challenges\.cloudflare\.com", re.IGNORECASE),
    re.compile(r"just a moment", re.IGNORECASE),
    re.compile(r"verifying\s+you\s+are\s+human", re.IGNORECASE),
    re.compile(r"sorry,\s*you\s+have\s+been\s+blocked", re.IGNORECASE),
    re.compile(r"access\s+to\s+this\s+page\s+has\s+been\s+denied", re.IGNORECASE),
    re.compile(r"enable cookies", re.IGNORECASE),
    re.compile(r"attention required!\s*\|\s*cloudflare", re.IGNORECASE),
    re.compile(r"g-recaptcha", re.IGNORECASE),
    re.compile(r"hcaptcha", re.IGNORECASE),
    re.compile(r"px-captcha", re.IGNORECASE),
    re.compile(
        r"azion\s+waf|request\s+blocked\s+by\s+azion|azion.*challenge",
        re.IGNORECASE,
    ),
)


def validate_portal_listing_url(raw_url: str) -> str:
    """Strictly allowlists HTTPS OLX and Webmotors car listing URLs to prevent SSRF."""
    url = (raw_url or "").strip()
    if not url:
        raise ValueError("URL do anúncio é obrigatória.")

    parsed = urlsplit(url)
    if parsed.scheme.lower() != "https":
        raise ValueError("Apenas URLs HTTPS de portais suportados são aceitas.")
    if parsed.username or parsed.password or parsed.port is not None:
        raise ValueError("URL inválida.")

    host = (parsed.hostname or "").lower()
    path = parsed.path or ""
    query = parse_qs(parsed.query)

    is_olx = host == "olx.com.br" or host.endswith(".olx.com.br")
    is_webmotors = host == "webmotors.com.br" or host.endswith(".webmotors.com.br")

    if is_olx:
        if path.startswith("/vi/") or "rec" in query:
            raise ValueError("URL de anúncio OLX inválida.")
        if not re.search(r"/(carros-vans-e-utilitarios|d)(/|$)", path, re.IGNORECASE):
            raise ValueError("URL OLX não corresponde a um anúncio de carro.")
        return url

    if is_webmotors:
        if not re.search(r"/comprar/", path, re.IGNORECASE):
            raise ValueError("URL Webmotors não corresponde a um anúncio de carro.")
        return url

    raise ValueError("Portal não suportado para verificação de disponibilidade.")


def matches_portal_listing_url(url: str) -> bool:
    """Checks whether a resolved post-redirect URL still points to a specific car ad."""
    if not url:
        return False
    try:
        validate_portal_listing_url(url)
    except ValueError:
        return False

    parsed = urlsplit(url)
    host = (parsed.hostname or "").lower()
    path = (parsed.path or "").rstrip("/")

    if host == "olx.com.br" or host.endswith(".olx.com.br"):
        return bool(re.search(r"/d/|-\d{5,}$", path, re.IGNORECASE))
    if host == "webmotors.com.br" or host.endswith(".webmotors.com.br"):
        return not re.search(r"/(?:veiculo-)?nao-encontrado", path, re.IGNORECASE)
    return False


def check_listing_url_availability(
    url: str,
    session: Optional[Any] = None,
    timeout: float = REQUEST_TIMEOUT_SECONDS,
) -> Tuple[str, str]:
    """
    Performs a bounded HTTP check on a listing URL and returns (status, reason),
    where status is one of 'active', 'inactive', or 'unknown'.
    """
    validated_url = validate_portal_listing_url(url)

    owns_session = session is None
    http = session or requests.Session()
    if hasattr(http, "max_redirects"):
        http.max_redirects = 5

    res = None
    try:
        res = http.get(
            validated_url,
            timeout=timeout,
            allow_redirects=True,
            stream=True,
            headers={
                "User-Agent": DEFAULT_USER_AGENT,
                "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
                "Accept-Language": "pt-BR,pt;q=0.9,en;q=0.8",
            },
        )
        status_code = int(getattr(res, "status_code", 0) or 0)
        if status_code in (404, 410):
            return "inactive", f"http_{status_code}"
        if status_code == 403 or status_code == 429 or status_code >= 500 or status_code < 200:
            return "unknown", f"http_{status_code}"

        final_url = str(getattr(res, "url", "") or validated_url)
        if not matches_portal_listing_url(final_url):
            return "inactive", "redirected_away"

        if hasattr(res, "iter_content"):
            chunks = []
            read_bytes = 0
            for chunk in res.iter_content(chunk_size=16_384):
                if not chunk:
                    continue
                if isinstance(chunk, str):
                    chunk_bytes = chunk.encode("utf-8", errors="replace")
                else:
                    chunk_bytes = chunk
                remaining = MAX_HTML_BYTES - read_bytes
                if remaining <= 0:
                    break
                chunks.append(chunk_bytes[:remaining])
                read_bytes += min(len(chunk_bytes), remaining)
                if read_bytes >= MAX_HTML_BYTES:
                    break
            raw_bytes = b"".join(chunks)
            encoding = getattr(res, "encoding", None) or "utf-8"
            body = raw_bytes.decode(encoding, errors="replace")
        else:
            body = str(getattr(res, "text", "") or "")[:MAX_HTML_BYTES]

        if not body or len(body.strip()) < 200:
            return "unknown", "empty_body"

        if any(pat.search(body) for pat in CHALLENGE_HTML_PATTERNS):
            return "unknown", "anti_bot_challenge"

        if any(pat.search(body) for pat in UNAVAILABLE_HTML_PATTERNS):
            return "inactive", "unavailable_marker"

        return "active", "http_200_live"
    except requests.TooManyRedirects:
        return "inactive", "too_many_redirects"
    except Exception:
        return "unknown", "network_error"
    finally:
        if res is not None and hasattr(res, "close"):
            try:
                res.close()
            except Exception:
                pass
        if owns_session and hasattr(http, "close"):
            try:
                http.close()
            except Exception:
                pass


class PocketBaseAdminClient:
    """Minimal synchronous PocketBase admin REST client for backend listing moderation."""

    def __init__(
        self,
        base_url: Optional[str] = None,
        email: Optional[str] = None,
        password: Optional[str] = None,
        token: Optional[str] = None,
        session: Optional[requests.Session] = None,
    ):
        self.base_url = (base_url if base_url is not None else settings.POCKETBASE_URL).strip().rstrip("/")
        self.email = (email if email is not None else settings.POCKETBASE_EMAIL).strip()
        self.password = password if password is not None else settings.POCKETBASE_PASSWORD
        self.static_token = (token if token is not None else settings.POCKETBASE_TOKEN).strip()
        self._cached_token = self.static_token
        self.session = session or requests.Session()

    @property
    def is_configured(self) -> bool:
        return bool(self.base_url and (self.static_token or (self.email and self.password)))

    def ensure_token(self, force_refresh: bool = False) -> str:
        if self.static_token:
            return self.static_token
        if self._cached_token and not force_refresh:
            return self._cached_token
        if not self.email or not self.password:
            raise RuntimeError("PocketBase credentials are not configured.")

        payload = {"identity": self.email, "password": self.password}
        for endpoint in (
            f"{self.base_url}/api/collections/_superusers/auth-with-password",
            f"{self.base_url}/api/collections/users/auth-with-password",
        ):
            res = self.session.post(endpoint, json=payload, timeout=8.0)
            if res.status_code == 200:
                tok = str((res.json() or {}).get("token") or "")
                if tok:
                    self._cached_token = tok
                    return tok
        raise RuntimeError("PocketBase admin authentication failed.")

    def request(self, method: str, path: str, **kwargs) -> requests.Response:
        token = self.ensure_token()
        headers = dict(kwargs.pop("headers", {}) or {})
        headers["Authorization"] = f"Bearer {token}"
        url = f"{self.base_url}{path}"
        res = self.session.request(method, url, headers=headers, timeout=8.0, **kwargs)
        if res.status_code == 401 and not self.static_token:
            token = self.ensure_token(force_refresh=True)
            headers["Authorization"] = f"Bearer {token}"
            res = self.session.request(method, url, headers=headers, timeout=8.0, **kwargs)
        return res


def _pb_quote(value: str) -> str:
    return '"' + value.replace("\\", "\\\\").replace('"', '\\"') + '"'


def _is_older_than_hours(rec: Dict[str, Any], hours: int) -> bool:
    raw = str(rec.get("last_seen_at") or rec.get("updated") or rec.get("created") or "").strip()
    if not raw:
        return True
    try:
        dt = datetime.fromisoformat(raw.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt < (datetime.now(timezone.utc) - timedelta(hours=hours))
    except Exception:
        return False


def _infer_portal_name(ref: str) -> str:
    low = ref.lower()
    if "olx.com.br" in low:
        return "OLX Carros"
    if "webmotors.com.br" in low:
        return "Webmotors"
    return "Outro portal"


def _upsert_blocked_ref(
    pb: PocketBaseAdminClient,
    ref: str,
    reason: str,
    carro_id: str,
    created_by: str,
) -> None:
    try:
        pb.request(
            "POST",
            "/api/collections/car_blocked_refs/records",
            json={
                "ref": ref,
                "reason": reason,
                "carro_id": carro_id,
                "created_by": created_by,
            },
        )
    except Exception:
        pass


def _resolve_pending_reports_for_ref(
    pb: PocketBaseAdminClient,
    ref: str,
    status: str,
    verification_result: str,
    verified_at_iso: str,
) -> None:
    try:
        filt = f'car_ref = {_pb_quote(ref)} && (status = "pending" || status = "")'
        res = pb.request(
            "GET",
            "/api/collections/car_availability_reports/records",
            params={"filter": filt, "perPage": 50, "fields": "id"},
        )
        if res.status_code != 200:
            return
        for item in res.json().get("items", []):
            rid = item.get("id")
            if rid:
                pb.request(
                    "PATCH",
                    f"/api/collections/car_availability_reports/records/{rid}",
                    json={
                        "status": status,
                        "verification_result": verification_result,
                        "verified_at": verified_at_iso,
                    },
                )
    except Exception:
        pass


def _record_status_change_history(
    pb: PocketBaseAdminClient,
    car_rec: Dict[str, Any],
    now_iso: str,
) -> None:
    try:
        price = car_rec.get("price")
        if not isinstance(price, (int, float)) or price <= 0:
            return
        ref = str(car_rec.get("ref") or "")
        pb.request(
            "POST",
            "/api/collections/carros_history/records",
            json={
                "carro_id": str(car_rec.get("id") or ""),
                "ref": ref,
                "id_listing": str(car_rec.get("id_listing") or ""),
                "portal": _infer_portal_name(ref),
                "text_description": str(car_rec.get("text_description") or ""),
                "brand": str(car_rec.get("brand") or ""),
                "model": str(car_rec.get("model") or ""),
                "version": str(car_rec.get("version") or ""),
                "year": car_rec.get("year") or 0,
                "price": price,
                "mileage_km": car_rec.get("mileage_km") or 0,
                "transmission": str(car_rec.get("transmission") or ""),
                "fuel": str(car_rec.get("fuel") or ""),
                "engine_size": str(car_rec.get("engine_size") or ""),
                "is_turbo": bool(car_rec.get("is_turbo")),
                "seller_type": str(car_rec.get("seller_type") or ""),
                "neighborhood": str(car_rec.get("neighborhood") or ""),
                "city": str(car_rec.get("city") or ""),
                "state": str(car_rec.get("state") or ""),
                "fipe_price": car_rec.get("fipe_price") or 0,
                "fipe_code": str(car_rec.get("fipe_code") or ""),
                "fipe_brand": str(car_rec.get("fipe_brand") or ""),
                "fipe_model": str(car_rec.get("fipe_model") or ""),
                "fipe_year": car_rec.get("fipe_year") or 0,
                "fipe_ref_period": str(car_rec.get("fipe_ref_period") or ""),
                "fipe_diff_pct": car_rec.get("fipe_diff_pct") or 0,
                "event_type": "status_change",
                "recorded_at": now_iso,
            },
        )
    except Exception:
        pass


def report_listing_unavailable(
    carro_id: str,
    car_ref: str,
    car_title: str = "",
    reason: str = "unavailable",
    reporter_fingerprint: str = "",
    reporter_user: str = "",
    pb_client: Optional[PocketBaseAdminClient] = None,
    check_fn=check_listing_url_availability,
) -> Dict[str, Any]:
    """
    Verifies a listing URL in real time and persists/processes the user report
    in PocketBase when admin credentials are configured.
    """
    validated_ref = validate_portal_listing_url(car_ref)
    url_status, detail = check_fn(validated_ref)
    now_iso = datetime.now(timezone.utc).isoformat()

    pb = pb_client or PocketBaseAdminClient()
    if not pb.is_configured:
        return {
            "action": "check_only",
            "url_status": url_status,
            "detail": detail,
            "report_saved": False,
            "reports_count": 0,
        }

    # Verify carro_id belongs to car_ref to prevent spoofing
    car_res = pb.request("GET", f"/api/collections/carros_temp/records/{carro_id}")
    if car_res.status_code == 404:
        raise LookupError("Anúncio não encontrado.")
    if car_res.status_code != 200:
        raise RuntimeError(f"Erro ao consultar anúncio no PocketBase ({car_res.status_code}).")

    car_rec = car_res.json()
    stored_ref = str(car_rec.get("ref") or "").strip()
    if stored_ref != validated_ref.strip():
        raise ValueError("Identificador e URL do anúncio não correspondem.")

    reporter_key = (reporter_user or reporter_fingerprint or "anonymous").strip()[:120]
    dedup_key = f"{carro_id}::{reporter_key}"

    report_saved = False
    try:
        rep_res = pb.request(
            "POST",
            "/api/collections/car_availability_reports/records",
            json={
                "carro_id": carro_id,
                "car_ref": validated_ref,
                "car_title": car_title or str(car_rec.get("text_description") or ""),
                "reason": reason or "unavailable",
                "reporter_user": reporter_user,
                "reporter_fingerprint": reporter_fingerprint,
                "dedup_key": dedup_key,
                "status": "pending",
                "verification_result": url_status,
                "verified_at": now_iso if url_status != "unknown" else "",
            },
        )
        if rep_res.status_code in (200, 201, 400):
            report_saved = True
    except Exception as exc:
        logger.warning("Failed to insert car_availability_reports record: %s", exc)

    reports_count = 1
    try:
        cnt_res = pb.request(
            "GET",
            "/api/collections/car_availability_reports/records",
            params={
                "filter": f"carro_id = {_pb_quote(carro_id)}",
                "perPage": 1,
                "fields": "id",
            },
        )
        if cnt_res.status_code == 200:
            reports_count = max(1, int(cnt_res.json().get("totalItems") or 1))
    except Exception:
        pass

    should_deactivate = url_status == "inactive" or (
        url_status == "unknown"
        and (
            reports_count >= settings.UNAVAILABLE_REPORT_THRESHOLD
            or _is_older_than_hours(car_rec, 48)
        )
    )

    if should_deactivate:
        target_status = "sold" if reason == "sold" else "unavailable"
        unavail_reason = detail if url_status == "inactive" else "reported_unavailable"
        pb.request(
            "PATCH",
            f"/api/collections/carros_temp/records/{carro_id}",
            json={
                "listing_status": target_status,
                "unavailable_reason": unavail_reason,
                "unavailable_at": now_iso,
                "last_verified_at": now_iso,
                "unavailable_reports_count": reports_count,
            },
        )
        _upsert_blocked_ref(pb, validated_ref, unavail_reason, carro_id, "user_report")
        _record_status_change_history(pb, car_rec, now_iso)
        _resolve_pending_reports_for_ref(
            pb, validated_ref, "confirmed_unavailable", unavail_reason, now_iso
        )
        return {
            "action": "deactivated",
            "url_status": url_status,
            "detail": unavail_reason,
            "report_saved": report_saved,
            "reports_count": reports_count,
        }

    patch_payload: Dict[str, Any] = {
        "unavailable_reports_count": reports_count,
    }
    if url_status == "active":
        patch_payload["last_verified_at"] = now_iso
    pb.request("PATCH", f"/api/collections/carros_temp/records/{carro_id}", json=patch_payload)

    action = "queued_live" if url_status == "active" else "queued"
    return {
        "action": action,
        "url_status": url_status,
        "detail": detail,
        "report_saved": report_saved,
        "reports_count": reports_count,
    }
