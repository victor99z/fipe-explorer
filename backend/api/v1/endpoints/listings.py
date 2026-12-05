import threading
import time
from typing import Dict, List, Literal
from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, Field

from backend.core.rate_limit import get_client_ip
from backend.services.listing_availability_service import (
    check_listing_url_availability,
    report_listing_unavailable,
    validate_portal_listing_url,
)

router = APIRouter(prefix="/listings", tags=["Listings"])

# Dedicated sliding-window limiter for report/check endpoints (20 requests / 5 min per IP)
_REPORT_WINDOW_SECONDS = 300.0
_REPORT_MAX_HITS = 20
_report_hits: Dict[str, List[float]] = {}
_report_lock = threading.Lock()


def _enforce_report_rate_limit(request: Request) -> None:
    ip = get_client_ip(request)
    now = time.time()
    cutoff = now - _REPORT_WINDOW_SECONDS
    with _report_lock:
        timestamps = [t for t in _report_hits.get(ip, []) if t > cutoff]
        if len(timestamps) >= _REPORT_MAX_HITS:
            _report_hits[ip] = timestamps
            raise HTTPException(
                status_code=429,
                detail="Muitas solicitações de verificação em pouco tempo. Aguarde alguns minutos.",
            )
        timestamps.append(now)
        _report_hits[ip] = timestamps


class ReportUnavailableRequest(BaseModel):
    carro_id: str = Field(..., min_length=1, max_length=64)
    car_ref: str = Field(..., min_length=10, max_length=1000)
    car_title: str = Field("", max_length=400)
    reason: Literal["sold", "unavailable", "broken_link", "invalid"] = "unavailable"
    reporter_fingerprint: str = Field("", max_length=120)
    reporter_user: str = Field("", max_length=120)


class ReportUnavailableResponse(BaseModel):
    action: Literal["deactivated", "queued", "queued_live", "check_only"]
    url_status: Literal["active", "inactive", "unknown"]
    detail: str
    report_saved: bool
    reports_count: int


class CheckAvailabilityRequest(BaseModel):
    url: str = Field(..., min_length=10, max_length=1000)


class CheckAvailabilityResponse(BaseModel):
    url_status: Literal["active", "inactive", "unknown"]
    detail: str


@router.post("/report-unavailable", response_model=ReportUnavailableResponse)
def report_unavailable_endpoint(
    payload: ReportUnavailableRequest,
    request: Request,
):
    _enforce_report_rate_limit(request)
    try:
        return report_listing_unavailable(
            carro_id=payload.carro_id,
            car_ref=payload.car_ref,
            car_title=payload.car_title,
            reason=payload.reason,
            reporter_fingerprint=payload.reporter_fingerprint,
            reporter_user=payload.reporter_user,
        )
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(
            status_code=502,
            detail=f"Não foi possível processar o aviso de disponibilidade: {exc}",
        ) from exc


@router.post("/check-availability", response_model=CheckAvailabilityResponse)
def check_availability_endpoint(
    payload: CheckAvailabilityRequest,
    request: Request,
):
    _enforce_report_rate_limit(request)
    try:
        validated = validate_portal_listing_url(payload.url)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    status_val, detail = check_listing_url_availability(validated)
    return {"url_status": status_val, "detail": detail}
