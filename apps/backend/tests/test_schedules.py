import asyncio
import uuid
from datetime import UTC, datetime, timedelta

import pytest
import pytest_asyncio
from httpx import ASGITransport, AsyncClient
from sqlalchemy import select

from app.db.models import (
    Base,
    Membership,
    Role,
    ScheduleRun,
    TeamAssignment,
    Tenant,
    Wing,
    WingAssignment,
    WingMember,
    WingStatus,
)
from app.db.repositories import AgentRepository, TeamRepository
from app.main import app
from app.scheduler.audience import eligible_members
from app.scheduler.service import (
    ScheduleError,
    ScheduleRepository,
    SchedulerService,
    SchedulerWorker,
)
from app.scheduler.timing import (
    Timing,
    describe,
    next_fire,
    parse_timing,
    prepare_timing,
    upcoming,
)
from app.tenancy.context import TenantContext

T0 = datetime(2027, 1, 5, 10, 0, tzinfo=UTC)  # a Tuesday


def _at(text: str) -> datetime:
    return datetime.fromisoformat(text).replace(tzinfo=UTC)


# ---------------------------------------------------------------- timing


def test_every_x_minutes_counts_from_its_anchor():
    timing = prepare_timing({"kind": "minutes", "every": 45}, "UTC", now=T0)
    assert next_fire(timing, "UTC", after=T0) == T0 + timedelta(minutes=45)
    # Cron can't say "every 45 minutes"; the anchor keeps the spacing even.
    assert next_fire(timing, "UTC", after=T0 + timedelta(minutes=50)) == T0 + timedelta(
        minutes=90
    )
    assert describe(timing) == "Every 45 minutes"
    hours = prepare_timing({"kind": "hours", "every": 30}, "UTC", now=T0)
    assert upcoming(hours, "UTC", after=T0, count=2) == [
        T0 + timedelta(hours=30),
        T0 + timedelta(hours=60),
    ]
    with pytest.raises(ValueError, match="from 5"):
        prepare_timing({"kind": "minutes", "every": 2}, "UTC")


def test_daily_weekly_monthly_in_the_schedule_time_zone():
    daily = Timing(kind="daily", time="09:00")
    # 10:00 UTC is 15:30 in Kolkata: today's 09:00 has gone, so tomorrow 03:30 UTC.
    assert next_fire(daily, "Asia/Kolkata", after=T0) == _at("2027-01-06T03:30")

    weekly = Timing(kind="weekly", time="09:00", days=[0, 2])  # Mon, Wed
    assert next_fire(weekly, "UTC", after=T0) == _at("2027-01-06T09:00")
    assert describe(Timing(kind="weekly", time="09:00", days=[4, 0, 1, 2, 3])) == (
        "Weekly on weekdays at 09:00"
    )
    with pytest.raises(ValueError, match="at least one day"):
        Timing(kind="weekly", time="09:00", days=[])

    monthly = Timing(kind="monthly", time="09:00", day=31)
    # February has no 31st: the month's last day stands in.
    assert next_fire(monthly, "UTC", after=_at("2027-02-01T00:00")) == _at("2027-02-28T09:00")
    assert Timing(kind="monthly").day == 1 and Timing(kind="monthly").time == "09:00"


def test_daily_keeps_wall_clock_time_across_daylight_saving():
    daily = Timing(kind="daily", time="09:00")
    before = next_fire(daily, "America/New_York", after=_at("2027-03-13T15:00"))
    after = next_fire(daily, "America/New_York", after=_at("2027-03-14T15:00"))
    assert before == _at("2027-03-14T13:00")  # EDT from 14 March
    assert after == _at("2027-03-15T13:00")
    assert next_fire(daily, "America/New_York", after=_at("2027-03-12T15:00")) == _at(
        "2027-03-13T14:00"
    )


def test_one_time_cron_and_bad_input():
    with pytest.raises(ValueError, match="future"):
        prepare_timing({"kind": "once", "run_at": "2020-01-01T09:00"}, "UTC")
    once = prepare_timing({"kind": "once", "run_at": "2027-01-06T09:00"}, "UTC", now=T0)
    assert next_fire(once, "UTC", after=T0) == _at("2027-01-06T09:00")
    assert next_fire(once, "UTC", after=_at("2027-01-06T09:00")) is None

    cron = parse_timing({}, cron_expression="0 9 * * 1-5")  # a row from before timing
    assert cron.kind == "cron"
    assert next_fire(cron, "UTC", after=T0) == _at("2027-01-06T09:00")
    with pytest.raises(ValueError, match="cron"):
        prepare_timing({"kind": "cron", "cron": "not cron"}, "UTC")
    with pytest.raises(ValueError, match="timezone"):
        prepare_timing({"kind": "daily"}, "Mars/Olympus")
    with pytest.raises(ValueError, match="HH:MM"):
        Timing(kind="daily", time="9am")
    # Fields another kind uses are dropped, not stored.
    assert Timing(kind="daily", time="08:15", every=5, cron="x").as_dict() == {
        "kind": "daily",
        "time": "08:15",
    }


# ---------------------------------------------------------------- helpers


async def _team(session, context, slug: str):
    agents = AgentRepository(session, context)
    member = await agents.create_config(slug=f"{slug}-member", name=f"{slug} member")
    member_version = await agents.create_draft(
        config_id=member.id, instructions="Help", model_id="openai:gpt-4.1-mini", temperature=0
    )
    await agents.publish(member_version.id)
    teams = TeamRepository(session, context)
    config = await teams.create_config(slug=slug, name=slug.title())
    version = await teams.create_draft(
        config_id=config.id,
        instructions="Return a short answer.",
        mode="coordinate",
        model_id="openai:gpt-4.1-mini",
        temperature=0,
        member_config_ids=[member.id],
    )
    await teams.publish(version.id)
    return config


def _member(tenant_id, user_id: str, *, active=True, role=Role.end_user) -> Membership:
    return Membership(
        id=uuid.uuid4(),
        tenant_id=tenant_id,
        user_id=user_id,
        display_name=user_id.title(),
        email=f"{user_id}@example.test",
        role=role,
        is_active=active,
    )


async def _people(session, context, team):
    """u1 holds the team directly, u2 through an active wing, u3 directly but inactive."""
    tid = context.tenant_id
    wing = Wing(
        id=uuid.uuid4(),
        tenant_id=tid,
        slug="collections",
        name="Collections",
        status=WingStatus.active,
        created_by="admin",
    )
    session.add_all(
        [
            _member(tid, "u1"),
            _member(tid, "u2"),
            _member(tid, "u3", active=False),
            _member(tid, "u4"),
            wing,
        ]
    )
    await session.flush()
    session.add_all(
        [
            WingMember(
                id=uuid.uuid4(),
                tenant_id=tid,
                wing_id=wing.id,
                target_type="team",
                team_config_id=team.id,
            ),
            WingAssignment(
                id=uuid.uuid4(), tenant_id=tid, wing_id=wing.id, user_id="u2", assigned_by="a"
            ),
            *(
                TeamAssignment(
                    id=uuid.uuid4(),
                    tenant_id=tid,
                    team_config_id=team.id,
                    user_id=user_id,
                    assigned_by="a",
                )
                for user_id in ("u1", "u3")
            ),
        ]
    )
    await session.flush()
    return wing


def _values(team, **overrides):
    values = {
        "name": "Daily digest",
        "target_type": "team",
        "target_id": team.id,
        "timing": {"kind": "daily", "time": "09:00"},
        "timezone": "UTC",
        "message": "Summarize open support requests.",
        "enabled": True,
    }
    return values | overrides


class Recorder:
    def __init__(self):
        self.calls = []

    async def __call__(self, schedule, run, principal, version_id):
        self.calls.append(principal.user_id)
        return {"content": f"Done for {principal.user_id}", "run_id": f"run-{len(self.calls)}"}


# ---------------------------------------------------------------- repository


@pytest.mark.asyncio
async def test_org_schedule_lifecycle_and_tenant_isolation(session, tenant_a, tenant_b):
    session.info["tenant_id"] = tenant_a.tenant_id
    team = await _team(session, tenant_a, "digest")
    repo = ScheduleRepository(session, tenant_a)
    schedule = await repo.create(_values(team, input_payload={"channel": "support"}))
    assert schedule.next_run_at is not None
    assert schedule.cron_expression is None and schedule.timing["kind"] == "daily"

    await repo.set_enabled(schedule, False)
    assert schedule.next_run_at is None
    await repo.set_enabled(schedule, True)
    assert schedule.next_run_at is not None

    recorder = Recorder()
    run = await SchedulerService(session, tenant_a, runner=recorder).run(schedule.id)
    assert run.status == "completed" and run.run_id == "run-1"
    assert run.output["content"] == "Done for atlas-scheduler"
    assert run.user_id is None and run.started_at and run.completed_at
    assert schedule.last_status == "completed"
    assert len(await repo.runs(schedule.id)) == 1

    with pytest.raises(ScheduleError, match="published team or flow"):
        await repo.create(_values(team, name="Nope", target_id=uuid.uuid4()))

    session.info["tenant_id"] = tenant_b.tenant_id
    other = ScheduleRepository(session, tenant_b)
    assert await other.find() == []
    assert await other.get(schedule.id) is None
    with pytest.raises(LookupError):
        await SchedulerService(session, tenant_b, runner=recorder).run(schedule.id)


@pytest.mark.asyncio
async def test_audience_fans_out_and_checks_access_when_each_run_starts(session, tenant_a):
    session.info["tenant_id"] = tenant_a.tenant_id
    team = await _team(session, tenant_a, "nudges")
    wing = await _people(session, tenant_a, team)

    everyone = await eligible_members(session, tenant_a, "team", team.id)
    assert [m.user_id for m in everyone] == ["u1", "u2"]  # u3 inactive, u4 holds nothing
    in_wing = await eligible_members(session, tenant_a, "team", team.id, wing_id=wing.id)
    assert [m.user_id for m in in_wing] == ["u2"]

    repo = ScheduleRepository(session, tenant_a)
    with pytest.raises(ScheduleError, match="can't run this task"):
        await repo.create(_values(team, audience="users", audience_user_ids=["u1", "u4"]))
    with pytest.raises(ScheduleError, match="once an hour"):
        await repo.create(_values(team, audience="org", timing={"kind": "minutes", "every": 30}))

    org = await repo.create(_values(team, name="Everyone", audience="org"))
    recorder = Recorder()
    service = SchedulerService(session, tenant_a, runner=recorder)
    await service.run(org.id)
    assert sorted(recorder.calls) == ["u1", "u2"]  # each run acts as its person
    runs = await repo.runs(org.id)
    assert sorted(run.user_id for run in runs) == ["u1", "u2"]
    assert {run.status for run in runs} == {"completed"}

    selected = await repo.create(
        _values(team, name="Selected", audience="users", audience_user_ids=["u1", "u2"])
    )
    # u1 loses the team after the schedule was saved: their run is skipped, u2's still runs.
    await session.delete(
        await session.scalar(select(TeamAssignment).where(TeamAssignment.user_id == "u1"))
    )
    await session.flush()
    recorder.calls.clear()
    await service.run(selected.id)
    by_user = {run.user_id: run for run in await repo.runs(selected.id)}
    assert by_user["u1"].status == "skipped"
    assert by_user["u1"].error == "The user can no longer run this task"
    assert by_user["u2"].status == "completed"
    assert recorder.calls == ["u2"]

    # A wing that is switched off stops its schedules.
    in_wing_schedule = await repo.create(_values(team, name="Wing only", wing_id=wing.id))
    wing.status = WingStatus.inactive
    await session.flush()
    run = await service.run(in_wing_schedule.id)
    assert run.status == "skipped" and run.error == "The wing is not active"


@pytest.mark.asyncio
async def test_personal_schedule_rules(session, tenant_a):
    session.info["tenant_id"] = tenant_a.tenant_id
    team = await _team(session, tenant_a, "personal")
    await _people(session, tenant_a, team)
    u1 = TenantContext(tenant_a.tenant_id, "u1", Role.end_user, tenant_a.auth_org_id)
    repo = ScheduleRepository(session, u1)
    with pytest.raises(ScheduleError, match="every 15 minutes"):
        await repo.create(
            _values(team, timing={"kind": "minutes", "every": 10}), scope="user", owner="u1"
        )
    with pytest.raises(ScheduleError, match="cron is for admins"):
        await repo.create(
            _values(team, timing={"kind": "cron", "cron": "0 9 * * *"}), scope="user", owner="u1"
        )
    mine = await repo.create(_values(team), scope="user", owner="u1")
    recorder = Recorder()
    run = await SchedulerService(session, u1, runner=recorder).run(mine.id)
    assert run.user_id == "u1" and recorder.calls == ["u1"]

    # Once the owner is deactivated, their schedule stops doing work.
    member = await session.scalar(select(Membership).where(Membership.user_id == "u1"))
    member.is_active = False
    await session.flush()
    run = await SchedulerService(session, u1, runner=recorder).run(mine.id)
    assert run.status == "skipped"
    assert run.error == "The user is no longer active in this workspace"


@pytest.mark.asyncio
async def test_missed_occurrences_fire_once_and_one_time_schedules_finish(session, tenant_a):
    session.info["tenant_id"] = tenant_a.tenant_id
    team = await _team(session, tenant_a, "clock")
    repo = ScheduleRepository(session, tenant_a)
    hourly = await repo.create(_values(team, name="Hourly", timing={"kind": "hours", "every": 1}))
    now = datetime.now(UTC)
    hourly.next_run_at = now - timedelta(hours=5)  # Atlas was down for five hours
    once = await repo.create(
        _values(
            team,
            name="Once",
            timing={"kind": "once", "run_at": (now + timedelta(days=1)).strftime("%Y-%m-%dT%H:%M")},
        )
    )
    once.next_run_at = now - timedelta(minutes=1)
    await session.flush()

    claimed = await repo.claim_due(now)
    assert {schedule.name for schedule, _ in claimed} == {"Hourly", "Once"}
    assert await repo.claim_due(now) == []  # nothing left to replay
    await session.refresh(hourly)
    await session.refresh(once)
    assert now < hourly.next_run_at.replace(tzinfo=UTC) <= now + timedelta(hours=1)
    assert once.enabled is False and once.next_run_at is None
    # Its time has passed, so turning it back on needs a new time.
    once.timing = {"kind": "once", "run_at": "2026-01-01T09:00"}
    with pytest.raises(ScheduleError, match="already run"):
        await repo.set_enabled(once, True)


# ---------------------------------------------------------------- worker


@pytest_asyncio.fixture
async def http_db(monkeypatch):
    from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine

    eng = create_async_engine("sqlite+aiosqlite:///:memory:")
    async with eng.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    factory = async_sessionmaker(eng, expire_on_commit=False, class_=AsyncSession)
    tenant = Tenant(
        id=uuid.UUID("11111111-1111-1111-1111-111111111111"),
        auth_org_id="org_demo_acme",
        slug="acme",
        name="Acme Corp",
        branding={},
    )
    async with factory() as session:
        session.add(tenant)
        await session.commit()
    for target in (
        "app.db.session.SessionFactory",
        "app.auth.dependencies.SessionFactory",
        "app.agent_runtime.agent_os.SessionFactory",
        "app.scheduler.service.SessionFactory",
    ):
        monkeypatch.setattr(target, factory)
    yield {"factory": factory, "tenant_id": tenant.id}
    await eng.dispose()


def _ctx(tenant_id, user_id="admin-1", role=Role.tenant_admin):
    return TenantContext(tenant_id, user_id, role, "org_demo_acme")


@pytest.mark.asyncio
async def test_worker_queues_runs_and_runs_them_without_blocking_the_clock(http_db, monkeypatch):
    tenant_id = http_db["tenant_id"]
    admin = _ctx(tenant_id)
    gate = asyncio.Event()
    started = []

    async def slow_runner(self, schedule, run, principal, version_id):
        started.append(principal.user_id)
        await gate.wait()
        return {"content": "ok"}

    monkeypatch.setattr(SchedulerService, "_run_target", slow_runner)
    async with http_db["factory"]() as session:
        session.info["tenant_id"] = tenant_id
        team = await _team(session, admin, "worker")
        await _people(session, admin, team)
        repo = ScheduleRepository(session, admin)
        schedule = await repo.create(_values(team, audience="org"))
        schedule.next_run_at = datetime.now(UTC) - timedelta(seconds=1)
        # A run left behind by a worker that died long ago.
        stale = ScheduleRun(
            id=uuid.uuid4(),
            tenant_id=tenant_id,
            schedule_id=schedule.id,
            trigger="cron",
            status="running",
            session_id="old",
            output={},
            started_at=datetime.now(UTC) - timedelta(hours=3),
        )
        session.add(stale)
        await session.commit()

    worker = SchedulerWorker()
    worker.max_concurrency = 1
    await worker.tick()  # fires the schedule: two runs queued, one started
    await asyncio.sleep(0.05)
    assert len(started) == 1 and started[0] in {"u1", "u2"}
    await worker.tick()  # no free slot: the clock still ticks, nothing else starts
    assert len(started) == 1
    gate.set()
    await asyncio.gather(*(task for _, task in list(worker._running.values())))
    await worker.tick()
    await asyncio.gather(*(task for _, task in list(worker._running.values())))
    assert sorted(started) == ["u1", "u2"]

    async with http_db["factory"]() as session:
        runs = (await session.scalars(select(ScheduleRun))).all()
        by_session = {run.session_id: run for run in runs}
        assert by_session["old"].status == "error"
        assert by_session["old"].error == "Interrupted before it finished"
        fresh = [run for run in runs if run.session_id != "old"]
        assert sorted(run.status for run in fresh) == ["completed", "completed"]
        assert all(run.scheduled_for is not None for run in fresh)
    await worker.stop()


# ---------------------------------------------------------------- HTTP


def _headers(tenant_id, user_id="admin-1", role=Role.tenant_admin):
    return {
        "x-dev-tenant-id": str(tenant_id),
        "x-dev-user-id": user_id,
        "x-dev-role": role.value,
    }


@pytest.mark.asyncio
async def test_schedule_api_for_admins_and_members(http_db):
    tenant_id = http_db["tenant_id"]
    admin_ctx = _ctx(tenant_id)
    async with http_db["factory"]() as session:
        session.info["tenant_id"] = tenant_id
        team = await _team(session, admin_ctx, "api")
        other_team = await _team(session, admin_ctx, "secret")
        wing = await _people(session, admin_ctx, team)
        await session.commit()
    admin = _headers(tenant_id)
    u1 = _headers(tenant_id, "u1", Role.end_user)
    u2 = _headers(tenant_id, "u2", Role.end_user)
    tomorrow = (datetime.now(UTC) + timedelta(days=1)).strftime("%Y-%m-%dT09:00")

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        catalog = (await client.get("/api/admin/schedules/targets/catalog", headers=admin)).json()
        api_target = next(t for t in catalog["targets"] if t["name"] == "Api")
        assert api_target["wing_ids"] == [str(wing.id)]
        assert catalog["wings"][0]["name"] == "Collections"

        users = await client.get(
            "/api/admin/schedules/eligible-users",
            params={"target_type": "team", "target_id": str(team.id)},
            headers=admin,
        )
        assert [u["user_id"] for u in users.json()] == ["u1", "u2"]

        preview = await client.post(
            "/api/admin/schedules/preview",
            json={"timing": {"kind": "weekly", "days": [0], "time": "07:30"}, "timezone": "UTC"},
            headers=admin,
        )
        assert preview.json()["label"] == "Weekly on Mon at 07:30"
        assert len(preview.json()["next_runs"]) == 5
        bad = await client.post(
            "/api/admin/schedules/preview",
            json={"timing": {"kind": "once", "run_at": "2020-01-01T00:00"}},
            headers=admin,
        )
        assert bad.json() == {
            "valid": False,
            "error": "Pick a time in the future for a one-time schedule",
            "label": None,
            "next_runs": [],
        }

        created = await client.post(
            "/api/admin/schedules",
            json={
                "name": "Morning nudge",
                "wing_id": str(wing.id),
                "target_type": "team",
                "target_id": str(team.id),
                "audience": "users",
                "audience_user_ids": ["u2"],
                "timing": {"kind": "once", "run_at": tomorrow},
                "timezone": "Asia/Kolkata",
                "message": "Remind me of overdue accounts.",
            },
            headers=admin,
        )
        assert created.status_code == 201, created.text
        org_schedule = created.json()
        assert org_schedule["wing"]["name"] == "Collections"
        assert org_schedule["target"]["name"] == "Api"
        assert org_schedule["audience_label"] == "1 selected user"
        assert org_schedule["timing_label"] == f"Once at {tomorrow.replace('T', ' ')}"
        duplicate = await client.post(
            "/api/admin/schedules",
            json={
                "name": "Morning nudge",
                "target_type": "team",
                "target_id": str(team.id),
                "timing": {"kind": "daily"},
                "message": "x",
            },
            headers=admin,
        )
        assert duplicate.status_code == 409
        # Members can't reach the admin routes.
        assert (await client.get("/api/admin/schedules", headers=u1)).status_code == 403

        # A member schedules a team they hold, for themselves.
        targets = (await client.get("/api/me/schedules/targets", headers=u1)).json()
        assert [t["name"] for t in targets] == ["Api"]
        too_fast = await client.post(
            "/api/me/schedules",
            json={
                "name": "Mine",
                "target_type": "team",
                "target_id": str(team.id),
                "timing": {"kind": "minutes", "every": 5},
                "message": "Check my queue",
            },
            headers=u1,
        )
        assert too_fast.status_code == 400
        not_mine = await client.post(
            "/api/me/schedules",
            json={
                "name": "Sneaky",
                "target_type": "team",
                "target_id": str(other_team.id),
                "timing": {"kind": "daily"},
                "message": "x",
            },
            headers=u1,
        )
        assert not_mine.status_code == 403
        mine = await client.post(
            "/api/me/schedules",
            json={
                "name": "Morning nudge",  # names are per owner, so this one is free
                "target_type": "team",
                "target_id": str(team.id),
                "timing": {"kind": "hours", "every": 2},
                "timezone": "Asia/Kolkata",
                "message": "Check my queue",
            },
            headers=u1,
        )
        assert mine.status_code == 201, mine.text
        personal_id = mine.json()["id"]
        assert mine.json()["owner"] == {"user_id": "u1", "name": "U1"}

        # Someone else's schedule doesn't exist as far as u2 is concerned.
        for method, path, body in (
            ("GET", f"/api/me/schedules/{personal_id}/runs", None),
            ("PATCH", f"/api/me/schedules/{personal_id}", {"name": "Mine now"}),
            ("POST", f"/api/me/schedules/{personal_id}/state", {"enabled": False}),
            ("POST", f"/api/me/schedules/{personal_id}/run", None),
            ("DELETE", f"/api/me/schedules/{personal_id}", None),
        ):
            response = await client.request(method, path, json=body, headers=u2)
            assert response.status_code == 404, (method, path)
        assert (await client.get("/api/me/schedules", headers=u2)).json() == []

        # Admins see personal schedules in their own tab: they may pause or delete, not edit or run.
        listed = (
            await client.get("/api/admin/schedules", params={"scope": "user"}, headers=admin)
        ).json()
        assert [s["id"] for s in listed] == [personal_id]
        assert listed[0]["owner"]["name"] == "U1"
        assert (
            await client.patch(
                f"/api/admin/schedules/{personal_id}", json={"name": "x"}, headers=admin
            )
        ).status_code == 403
        assert (
            await client.post(f"/api/admin/schedules/{personal_id}/run", headers=admin)
        ).status_code == 403
        paused = await client.post(
            f"/api/admin/schedules/{personal_id}/state", json={"enabled": False}, headers=admin
        )
        assert paused.json()["enabled"] is False and paused.json()["next_run_at"] is None

        # Run now queues the work; a second press while it waits is refused.
        queued = await client.post(f"/api/me/schedules/{personal_id}/run", headers=u1)
        assert queued.status_code == 202
        assert [(r["status"], r["user"]["user_id"]) for r in queued.json()] == [("queued", "u1")]
        again = await client.post(f"/api/me/schedules/{personal_id}/run", headers=u1)
        assert again.status_code == 409
        runs = (await client.get(f"/api/me/schedules/{personal_id}/runs", headers=u1)).json()
        assert len(runs) == 1

        edited = await client.patch(
            f"/api/admin/schedules/{org_schedule['id']}",
            json={"audience": "org", "timing": {"kind": "daily", "time": "08:00"}},
            headers=admin,
        )
        assert edited.status_code == 200, edited.text
        assert edited.json()["audience"] == "org"
        assert edited.json()["audience_user_ids"] == []
        assert edited.json()["timing_label"] == "Daily at 08:00"

        assert (
            await client.delete(f"/api/me/schedules/{personal_id}", headers=u1)
        ).status_code == 204
        assert (
            await client.delete(f"/api/admin/schedules/{org_schedule['id']}", headers=admin)
        ).status_code == 204
