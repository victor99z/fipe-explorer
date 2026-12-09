import unittest
from datetime import datetime, timezone, timedelta
from types import SimpleNamespace
from typing import Any, Dict, List

from fastapi import HTTPException

from backend.api.v1.endpoints.listings import (
    CheckAvailabilityRequest,
    ReportUnavailableRequest,
    check_availability_endpoint,
    report_unavailable_endpoint,
)
from backend.services.listing_availability_service import (
    PocketBaseAdminClient,
    check_listing_url_availability,
    report_listing_unavailable,
    validate_portal_listing_url,
)


class _FakeHttpResponse:
    def __init__(self, status_code: int, url: str = "", text: str = "", json_data: Any = None):
        self.status_code = status_code
        self.url = url
        self.text = text
        self.encoding = "utf-8"
        self._json = json_data

    def iter_content(self, chunk_size: int = 16384):
        raw = self.text.encode("utf-8")
        for i in range(0, len(raw), chunk_size):
            yield raw[i : i + chunk_size]

    def json(self):
        return self._json

    def close(self):
        pass


class _FakeHttpSession:
    def __init__(self, response: _FakeHttpResponse):
        self._response = response
        self.max_redirects = 5

    def get(self, url: str, **_kwargs):
        return self._response

    def close(self):
        pass


class _FakePocketBaseAdmin(PocketBaseAdminClient):
    def __init__(self, car_record: Dict[str, Any], initial_reports: int = 0):
        super().__init__(base_url="http://pb.test", token="static-tok")
        self.car_record = dict(car_record)
        self.reports_total = initial_reports
        self.requests: List[Dict[str, Any]] = []

    def request(self, method: str, path: str, **kwargs):
        self.requests.append({"method": method, "path": path, **kwargs})
        if method == "GET" and path.startswith("/api/collections/carros_temp/records/"):
            cid = path.rsplit("/", 1)[-1]
            if cid != self.car_record["id"]:
                return _FakeHttpResponse(404, json_data={})
            return _FakeHttpResponse(200, json_data=self.car_record)

        if method == "POST" and path == "/api/collections/car_availability_reports/records":
            self.reports_total += 1
            return _FakeHttpResponse(200, json_data={"id": f"rep-{self.reports_total}"})

        if method == "GET" and path == "/api/collections/car_availability_reports/records":
            return _FakeHttpResponse(200, json_data={"totalItems": self.reports_total, "items": []})

        if method == "PATCH" and path.startswith("/api/collections/carros_temp/records/"):
            self.car_record.update(kwargs.get("json") or {})
            return _FakeHttpResponse(200, json_data=self.car_record)

        if method == "POST" and path in (
            "/api/collections/car_blocked_refs/records",
            "/api/collections/carros_history/records",
        ):
            return _FakeHttpResponse(200, json_data={"id": "created-1"})

        return _FakeHttpResponse(200, json_data={})


class TestListingAvailability(unittest.TestCase):
    def test_ssrf_allowlist_validation(self):
        valid_olx = "https://sc.olx.com.br/norte-de-santa-catarina/autos-e-pecas/carros-vans-e-utilitarios/hb20-123456"
        self.assertEqual(validate_portal_listing_url(valid_olx), valid_olx)

        valid_wm = "https://www.webmotors.com.br/comprar/hyundai/hb20/2021/12345"
        self.assertEqual(validate_portal_listing_url(valid_wm), valid_wm)

        for bad_url in (
            "http://127.0.0.1:8090/api/health",
            "https://169.254.169.254/latest/meta-data/",
            "https://evil.com/carros-vans-e-utilitarios/x-123",
            "https://olx.com.br:8443/d/carros/x-123",
            "https://user:pass@sc.olx.com.br/d/carros/x-123",
            "https://www.olx.com.br/vi/123456?rec=1",
            "https://www.webmotors.com.br/carros/sc-joinville",
        ):
            with self.assertRaises(ValueError):
                validate_portal_listing_url(bad_url)

    def test_url_availability_classifications(self):
        olx_url = "https://sc.olx.com.br/d/carros/onix-1234567"
        self.assertEqual(
            check_listing_url_availability(
                olx_url, session=_FakeHttpSession(_FakeHttpResponse(404, olx_url))
            ),
            ("inactive", "http_404"),
        )
        self.assertEqual(
            check_listing_url_availability(
                olx_url,
                session=_FakeHttpSession(
                    _FakeHttpResponse(200, "https://www.olx.com.br/autos-e-pecas/carros-vans-e-utilitarios", "<html>" * 80)
                ),
            ),
            ("inactive", "redirected_away"),
        )
        self.assertEqual(
            check_listing_url_availability(
                olx_url,
                session=_FakeHttpSession(
                    _FakeHttpResponse(
                        200,
                        olx_url,
                        "<html><body>" + (" " * 250) + "Que pena! Esse anúncio não existe mais</body></html>",
                    )
                ),
            ),
            ("inactive", "unavailable_marker"),
        )
        self.assertEqual(
            check_listing_url_availability(
                olx_url, session=_FakeHttpSession(_FakeHttpResponse(403, olx_url, "Cloudflare"))
            ),
            ("unknown", "http_403"),
        )
        self.assertEqual(
            check_listing_url_availability(
                olx_url,
                session=_FakeHttpSession(
                    _FakeHttpResponse(200, olx_url, "<html><body>" + ("Chevrolet Onix LT 2022 " * 25) + "</body></html>")
                ),
            ),
            ("active", "http_200_live"),
        )
        self.assertEqual(
            check_listing_url_availability(
                olx_url,
                session=_FakeHttpSession(
                    _FakeHttpResponse(
                        200,
                        olx_url,
                        "<html><head><title>OLX</title></head><body><h1>A página não foi encontrada...</h1><p>Não conseguimos localizar a página que você desejava. Tente fazer uma nova busca.</p>"
                        + (" " * 120)
                        + "</body></html>",
                    )
                ),
            ),
            ("inactive", "unavailable_marker"),
        )
        self.assertEqual(
            check_listing_url_availability(
                olx_url,
                session=_FakeHttpSession(
                    _FakeHttpResponse(
                        200,
                        olx_url,
                        '<html><head><script src="https://cdn.azion.net/app.js"></script></head><body>'
                        + ("Hyundai HB20 Vision 2022 " * 20)
                        + "</body></html>",
                    )
                ),
            ),
            ("active", "http_200_live"),
        )

    def test_report_rejects_id_ref_mismatch_and_deactivates_on_404_or_threshold(self):
        ref = "https://sc.olx.com.br/d/carros/civic-999888"
        fresh_ts = datetime.now(timezone.utc).isoformat()
        pb = _FakePocketBaseAdmin(
            {
                "id": "car-1",
                "ref": ref,
                "text_description": "Honda Civic 2020",
                "price": 110000,
                "last_seen_at": fresh_ts,
            }
        )

        # Mismatched car_ref vs stored record ref must raise ValueError
        with self.assertRaises(ValueError):
            report_listing_unavailable(
                carro_id="car-1",
                car_ref="https://sc.olx.com.br/d/carros/other-111222",
                pb_client=pb,
                check_fn=lambda _u: ("inactive", "http_404"),
            )

        # Confirmed 404 immediately deactivates & inserts blocked_ref
        res_404 = report_listing_unavailable(
            carro_id="car-1",
            car_ref=ref,
            reason="sold",
            reporter_fingerprint="fp-1",
            pb_client=pb,
            check_fn=lambda _u: ("inactive", "http_404"),
        )
        self.assertEqual(res_404["action"], "deactivated")
        self.assertEqual(pb.car_record["listing_status"], "sold")
        self.assertTrue(
            any(r["path"] == "/api/collections/car_blocked_refs/records" for r in pb.requests)
        )

        # Unknown (403) below threshold queues first report, then threshold=2 deactivates
        pb2 = _FakePocketBaseAdmin(
            {
                "id": "car-2",
                "ref": ref,
                "text_description": "Honda Civic 2020",
                "price": 110000,
                "last_seen_at": fresh_ts,
            }
        )
        first = report_listing_unavailable(
            carro_id="car-2",
            car_ref=ref,
            reporter_fingerprint="fp-a",
            pb_client=pb2,
            check_fn=lambda _u: ("unknown", "http_403"),
        )
        self.assertEqual(first["action"], "queued")

        second = report_listing_unavailable(
            carro_id="car-2",
            car_ref=ref,
            reporter_fingerprint="fp-b",
            pb_client=pb2,
            check_fn=lambda _u: ("unknown", "http_403"),
        )
        self.assertEqual(second["action"], "deactivated")
        self.assertEqual(pb2.car_record["listing_status"], "unavailable")

        # Stale (>48h) + unknown deactivates on first report
        stale_ts = (datetime.now(timezone.utc) - timedelta(hours=72)).isoformat()
        pb3 = _FakePocketBaseAdmin(
            {
                "id": "car-3",
                "ref": ref,
                "text_description": "Honda Civic 2020",
                "price": 110000,
                "last_seen_at": stale_ts,
            }
        )
        stale_res = report_listing_unavailable(
            carro_id="car-3",
            car_ref=ref,
            reporter_fingerprint="fp-c",
            pb_client=pb3,
            check_fn=lambda _u: ("unknown", "http_403"),
        )
        self.assertEqual(stale_res["action"], "deactivated")

    def test_fastapi_endpoint_rejects_ssrf_url(self):
        fake_req = SimpleNamespace(
            headers={},
            client=SimpleNamespace(host="127.0.0.1"),
        )
        with self.assertRaises(HTTPException) as ctx:
            check_availability_endpoint(
                CheckAvailabilityRequest(url="https://127.0.0.1/secret"),
                fake_req,  # type: ignore[arg-type]
            )
        self.assertEqual(ctx.exception.status_code, 400)

        with self.assertRaises(HTTPException) as ctx_rep:
            report_unavailable_endpoint(
                ReportUnavailableRequest(
                    carro_id="c1",
                    car_ref="https://169.254.169.254/latest",
                    reason="sold",
                ),
                fake_req,  # type: ignore[arg-type]
            )
        self.assertEqual(ctx_rep.exception.status_code, 400)


if __name__ == "__main__":
    unittest.main()
