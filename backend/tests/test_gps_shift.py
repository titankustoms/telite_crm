"""Open-shift display uses evidence snapshots; GPS acceptance remains strict."""

from datetime import datetime, timedelta
from zoneinfo import ZoneInfo
import pytest
from sqlalchemy import text
from conftest import create_tenant
from test_phase2 import bearer
from test_phase3_4 import always_shift, consent, fix, post


@pytest.mark.parametrize("hours_after_end", [0, 1, 13])
def test_open_overnight_status_keeps_snapshot_and_checkout_fence(system, monkeypatch, hours_after_end):
    tid, auth = create_tenant(system)
    api = system["api"]
    always_shift(system, tid)
    consent(api, auth)
    result = post(api, auth, "/attendance/punch-in", {"location": fix(), "work_mode": "OFFICE"})
    assert result.status_code == 201, result.text
    aid = result.json()["id"]
    end = datetime.now(ZoneInfo("Asia/Kolkata")).replace(hour=6, minute=0, second=0, microsecond=0)
    start = end - timedelta(hours=8)
    clock = end + timedelta(hours=hours_after_end)
    monkeypatch.setattr("app.operations.now", lambda: clock)
    monkeypatch.setattr("app.workforce.now", lambda: clock)
    with system["owner"].begin() as db:
        # Simulate an already accepted overnight punch, then an edited roster/fence.
        db.execute(
            text("""UPDATE app.attendance SET shift_date=:day,scheduled_start=:start,
            scheduled_end=:end,punch_in=:start,grace_minutes=12,break_minutes=30
            WHERE tenant_id=:tid AND id=:aid"""),
            {"tid": tid, "aid": aid, "day": start.date(), "start": start, "end": end},
        )
        db.execute(
            text("""UPDATE app.shifts SET start_local='09:00',end_local='17:00',
            end_day_offset=0,grace_minutes=2,weekdays=ARRAY[1]::smallint[] WHERE tenant_id=:tid"""),
            {"tid": tid},
        )
        db.execute(text("UPDATE app.branches SET lat=12,lng=78,radius_m=100 WHERE tenant_id=:tid"), {"tid": tid})
        db.execute(text("UPDATE app.users SET work_mode='FIELD' WHERE tenant_id=:tid"), {"tid": tid})
    status = api.get("/api/v1/attendance/status", headers=bearer(auth)).json()
    assert status["open"]["id"] == aid
    assert status["shift_date"] == start.date().isoformat()
    assert datetime.fromisoformat(status["scheduled_start"]) == start
    assert datetime.fromisoformat(status["scheduled_end"]) == end
    assert status["grace_minutes"] == 12
    assert status["work_mode"] == "OFFICE"
    assert status["office_fence"]["lat"] == 11.3
    assert status["office_fence"]["lng"] == 77.7
    assert status["scheduled_workday"] is True
    if hours_after_end > 12:
        assert (
            post(api, auth, f"/attendance/{aid}/punch-out", {"location": fix()}, status["open"]["version"]).json()[
                "error"
            ]["code"]
            == "ATTENDANCE_REVIEW_REQUIRED"
        )
        return
    # Both locations are fresh; the new branch centre must NOT authorize checkout.
    outside = fix(12, 78)
    outside["captured_at"] = clock.isoformat()
    denied = post(api, auth, f"/attendance/{aid}/punch-out", {"location": outside}, status["open"]["version"])
    assert denied.status_code == 422 and denied.json()["error"]["code"] == "OUTSIDE_GEOFENCE"
    original = fix()
    original["captured_at"] = clock.isoformat()
    # The prior location fixture uses the actual clock; omit travel comparisons
    # across the synthetic clock by giving that historical event the prior day.
    with system["owner"].begin() as db:
        db.execute(
            text("UPDATE app.location_events SET captured_at=:start WHERE tenant_id=:tid"), {"start": start, "tid": tid}
        )
    out = post(api, auth, f"/attendance/{aid}/punch-out", {"location": original}, status["open"]["version"])
    assert out.status_code == 200, out.text
    assert out.json()["status"] == "COMPLETE"
    assert datetime.fromisoformat(out.json()["scheduled_end"]) == end
    after = api.get("/api/v1/attendance/status", headers=bearer(auth)).json()
    assert after["open"] is None and after["work_mode"] == "FIELD"
    assert after["grace_minutes"] == 2


@pytest.mark.parametrize("invalid", ["accuracy", "old", "future", "fence_sum"])
def test_gps_limits_reject_without_writing_evidence(system, invalid):
    tid, auth = create_tenant(system)
    api = system["api"]
    always_shift(system, tid)
    consent(api, auth)
    point = fix()
    if invalid == "accuracy":
        point["accuracy_meters"] = 50.01
    elif invalid in ("old", "future"):
        point["captured_at"] = (
            datetime.fromisoformat(point["captured_at"]) + timedelta(seconds=61 if invalid == "future" else -61)
        ).isoformat()
    else:
        with system["owner"].begin() as db:
            db.execute(text("UPDATE app.branches SET radius_m=50 WHERE tenant_id=:tid"), {"tid": tid})
        point["lat"] += 0.00036  # ~40 m inside the fence, but +20 m accuracy exceeds 50 m.
        point["accuracy_meters"] = 20
    result = post(api, auth, "/attendance/punch-in", {"location": point, "work_mode": "OFFICE"})
    assert result.status_code == 422, result.text
    if invalid == "fence_sum":
        assert result.json()["error"]["code"] == "OUTSIDE_GEOFENCE"
    elif invalid != "accuracy":
        assert result.json()["error"]["code"] == "FRESH_ACCURATE_LOCATION_REQUIRED"
    with system["owner"].connect() as db:
        for table in ("attendance", "location_events", "travel_segments"):
            assert (
                db.execute(text(f"SELECT count(*) FROM app.{table} WHERE tenant_id=:tid"), {"tid": tid}).scalar_one()
                == 0
            )
