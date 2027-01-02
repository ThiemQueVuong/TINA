"""Stage-2 (API) gate — drive the full runtime.v1 lifecycle OVER HTTP, assert the status responses +
the delivered RuntimeEvents all conform to the frozen contract."""
import json
from pathlib import Path

import jsonschema
from fastapi.testclient import TestClient
from referencing import Registry, Resource

from runtime_kernel import Runtime
from runtime_kernel.api import create_app

SCHEMA = json.loads(
    (Path(__file__).resolve().parents[1] / "contracts" / "runtime.v1" / "runtime.schema.json").read_text()
)
_REGISTRY = Registry().with_resource(SCHEMA["$id"], Resource.from_contents(SCHEMA))


def _conforms(obj: dict, shape: str) -> None:
    jsonschema.Draft202012Validator(
        {"$ref": f"{SCHEMA['$id']}#/$defs/{shape}"}, registry=_REGISTRY
    ).validate(obj)


def test_lifecycle_over_http_conforms():
    events = []
    app = create_app(Runtime(profiles={"test": ["sleep", "30"]}, grace_sec=3.0), deliver=events.append)
    client = TestClient(app)

    r = client.post("/workloads", json={"workloadId": "w1", "profile": "test", "env": {}})
    assert r.status_code == 201
    _conforms(r.json(), "WorkloadStatus")

    assert client.get("/workloads/w1").json()["state"] == "running"
    assert any(s["workloadId"] == "w1" for s in client.get("/workloads").json())

    s = client.post("/workloads/w1/stop", json={"reason": "stopped"})
    assert s.status_code == 200 and s.json()["state"] == "stopped"
    _conforms(s.json(), "WorkloadStatus")

    d = client.delete("/workloads/w1")
    assert d.status_code == 200 and d.json()["state"] == "destroyed"

    # the API delivered the full legal lifecycle, every event conforming to runtime.v1
    assert [e.state.value for e in events] == ["starting", "running", "stopping", "stopped", "destroyed"]
    for e in events:
        _conforms(json.loads(e.model_dump_json(exclude_none=True)), "RuntimeEvent")


def test_unknown_profile_is_400_and_unknown_workload_404():
    client = TestClient(create_app(Runtime(profiles={})))
    assert client.post("/workloads", json={"workloadId": "x", "profile": "nope", "env": {}}).status_code == 400
    assert client.get("/workloads/missing").status_code == 404


def test_double_create_over_http_touches_not_respawns():
    """runtime.v1 idempotent create (ADR 0027): a second POST /workloads for a running workloadId
    returns its live status — no second spawn, no duplicate lifecycle events."""
    events = []
    app = create_app(Runtime(profiles={"test": ["sleep", "30"]}, grace_sec=3.0), deliver=events.append)
    client = TestClient(app)
    try:
        first = client.post("/workloads", json={"workloadId": "w1", "profile": "test", "env": {}})
        assert first.status_code == 201 and first.json()["state"] == "running"

        touched = client.post("/workloads", json={"workloadId": "w1", "profile": "test", "env": {}})
        assert touched.status_code == 201 and touched.json()["state"] == "running"
        _conforms(touched.json(), "WorkloadStatus")

        # one spawn's worth of events — the touch emitted nothing new
        assert [e.state.value for e in events] == ["starting", "running"]
    finally:
        client.post("/workloads/w1/stop", json={"reason": "stopped"})
        client.delete("/workloads/w1")


def test_async_stopping_backend_returns_409_and_reflects_stopping_to_stopped():
    """ECS StopTask is asynchronous: DELETE /workloads/{id} while the task is still stopping must
    return HTTP 409 (never an unhandled 500 traceback), truthfully mark the workload `stopping`,
    block duplicate recreates with 409, reflect `stopping -> stopped` once exit_code appears,
    and return 200 destroyed once cleanup confirms."""
    from runtime_kernel.backend import WorkloadHandle, WorkloadStopping
    from runtime_kernel.profiles import Runnable

    class _AsyncEcsLikeBackend:
        name = "ecs"
        stop_poll_interval = 0.01

        def __init__(self) -> None:
            self.code: int | None = None
            self.stop_calls = 0

        def start(self, workload_id: str, runnable: Runnable, env: dict, resources=None) -> WorkloadHandle:
            return WorkloadHandle(workload_id, f"arn:task/{workload_id}")

        def exit_code(self, h: WorkloadHandle) -> int | None:
            return self.code

        def terminate(self, h: WorkloadHandle) -> None:
            self.stop_calls += 1

        def kill(self, h: WorkloadHandle) -> None:
            self.terminate(h)
            if self.code is None:
                raise WorkloadStopping("ECS has not confirmed task termination yet")

        def cleanup(self, h: WorkloadHandle) -> None:
            if self.code is None:
                self.terminate(h)
                raise WorkloadStopping("ECS task is stopping; retry cleanup after it has stopped")

    events = []
    backend = _AsyncEcsLikeBackend()
    rt = Runtime(backend=backend, profiles={"bot": Runnable(image="tina/bot:dev")}, grace_sec=0.02)
    client = TestClient(create_app(rt, deliver=events.append))

    created = client.post("/workloads", json={"workloadId": "mtg-133", "profile": "bot", "env": {}})
    assert created.status_code == 201 and created.json()["state"] == "running"

    # First & second DELETE while ECS task is still stopping -> HTTP 409 (never 500)
    d1 = client.delete("/workloads/mtg-133")
    assert d1.status_code == 409, d1.text
    assert "stopping" in d1.json()["detail"].lower()
    assert client.get("/workloads/mtg-133").json()["state"] == "stopping"

    d2 = client.delete("/workloads/mtg-133")
    assert d2.status_code == 409, d2.text
    # Idempotent stopping event: emitted once, not duplicated on repeat DELETE
    assert [e.state.value for e in events] == ["starting", "running", "stopping"]

    # POST /workloads while stopping must return 409 instead of respawning
    recreate = client.post("/workloads", json={"workloadId": "mtg-133", "profile": "bot", "env": {}})
    assert recreate.status_code == 409

    # POST /workloads/{id}/stop when kill() cannot confirm yet also returns 409 (not 500)
    stop_resp = client.post("/workloads/mtg-133/stop", json={"reason": "stopped"})
    assert stop_resp.status_code == 409

    # Once substrate reports exit code, GET reflects stopping -> stopped (stopReason=stopped)
    backend.code = 143
    stopped = client.get("/workloads/mtg-133")
    assert stopped.status_code == 200
    assert stopped.json()["state"] == "stopped"
    assert stopped.json()["stopReason"] == "stopped"
    assert stopped.json()["exitCode"] == 143

    # Follow-up DELETE confirms cleanup and returns 200 destroyed
    d3 = client.delete("/workloads/mtg-133")
    assert d3.status_code == 200 and d3.json()["state"] == "destroyed"
    _conforms(d3.json(), "WorkloadStatus")
    assert [e.state.value for e in events] == ["starting", "running", "stopping", "stopped", "destroyed"]
