"""Per-account resource arbitration; no real model, Docker or LaunchAgent is changed."""
import copy
import importlib.util
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import json
import importlib.util
import os
import subprocess
import threading
from types import SimpleNamespace
import urllib.request
import urllib.error
from http.server import ThreadingHTTPServer

BIN = Path(__file__).resolve().parent.parent / "bin"
spec = importlib.util.spec_from_file_location("asr_control", BIN / "asr_control.py")
control = importlib.util.module_from_spec(spec); spec.loader.exec_module(control)


class Identity:
    def __init__(self):
        self.users = {"1": {"backend": "tinyasr", "enabled": True, "revision": 0},
                      "2": {"backend": "tinyasr", "enabled": True, "revision": 0}}
    def read(self, user_id=None):
        return {"account": copy.deepcopy(self.users.get(user_id)),
                "counts": {name: sum(u["enabled"] and u["backend"] == name for u in self.users.values()) for name in control.BACKENDS}}
    def update(self, uid, backend, enabled, revision):
        if self.users[uid]["revision"] != revision: raise control.ControlError(409, "Stale")
        self.users[uid] = {"backend": backend, "enabled": enabled, "revision": revision + 1}


class Workers:
    def __init__(self): self.running = {name: True for name in control.BACKENDS}; self.calls = []; self.busy_now = False; self.fail_start = False; self.can_drain = True
    def status(self, name): return {"running": self.running[name], "ready": self.running[name]}
    def start(self, name):
        if self.fail_start: raise control.ControlError(503, "Startup failed")
        self.calls.append(("start", name)); self.running[name] = True
    def stop(self, name): self.calls.append(("stop", name)); self.running[name] = False
    def busy(self): return self.busy_now
    def drain(self, name, enabled): self.calls.append(("drain", name, enabled)); return self.can_drain


class ControlTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory(); self.addCleanup(directory.cleanup)
        self.identity, self.workers = Identity(), Workers()
        self.controller = control.Controller(self.identity, self.workers, Path(directory.name) / "state.json", "fixture", grace=0)

    def test_launchagent_bootstrap_retries_transient_unloading_status(self):
        calls = []
        def run(args, **kwargs):
            calls.append(args)
            return subprocess.CompletedProcess(args, 5 if len(calls) == 1 else 0)
        with patch.dict("sys.modules", {"stack": SimpleNamespace(run=run)}), \
             patch.object(control.time, "sleep") as sleep:
            control.bootstrap_launchagent(Path("/fixture/asr-control.plist"))
        self.assertEqual(len(calls), 2)
        sleep.assert_called_once_with(1)

    def test_install_persists_enabled_profiles_without_persisting_tts_token(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            selected = SimpleNamespace(env={'COMPOSE_PROFILES': 'asr,speech', 'TTS_API_TOKEN': 'must-not-persist'},
                env_file=root / 'main.env', project='fixture', files=[str(root / 'compose.yml')], control_port=18987,
                services={'admin-api': {'environment': {'INTERNAL_API_SECRET': 'fixture-control-secret'}}})
            identity = control.instance_of(selected)
            fake_stack = SimpleNamespace(ROOT=root, HERE=BIN.parent)
            responses = [control.ControlError(503, 'not running'), {'instance': identity}]
            with patch.dict('sys.modules', {'stack': fake_stack}), patch.object(control.Path, 'home', return_value=root), \
                 patch.object(control.platform, 'system', return_value='Linux'), \
                 patch.object(control, 'request_json', side_effect=responses), \
                 patch.object(control.socket, 'socket') as sock, patch.object(control.subprocess, 'Popen'):
                sock.return_value.__enter__.return_value.connect_ex.return_value = 1
                control.install(selected)
            saved = json.loads((root / '.config/tina/asr-control' / identity / 'config.json').read_text())
            self.assertEqual(saved['env']['COMPOSE_PROFILES'], 'asr,speech')
            self.assertNotIn('TTS_API_TOKEN', saved['env'])

    def test_missing_optional_tinyasr_profile_keeps_runtime_status_available(self):
        selected = SimpleNamespace(services={"admin-api": {"environment": {}}}, endpoint=lambda *_: "")
        self.controller.workers = control.Workers(selected)
        with patch.object(control, "request_json") as probe:
            result = self.controller.status("1")
        self.assertFalse(result["workers"]["tinyasr"]["running"])
        self.assertFalse(result["workers"]["tinyasr"]["ready"])
        self.assertEqual(set(result["workers"]), {"tinyasr"})
        probe.assert_not_called()

    def test_pause_keeps_worker_required_by_another_account(self):
        self.controller.select("1", "tinyasr", False, 0)
        self.assertTrue(self.workers.running["tinyasr"])
        self.assertEqual(self.identity.users["2"]["backend"], "tinyasr")
        self.controller.select("2", "tinyasr", False, 0)
        self.assertFalse(self.workers.running["tinyasr"])
    def test_busy_sessions_and_inflight_audio_prevent_stop(self):
        self.workers.busy_now = True
        self.controller.select("1", "tinyasr", False, 0); self.controller.select("2", "tinyasr", False, 0)
        self.assertTrue(self.workers.running["tinyasr"])
        self.workers.busy_now = False; self.workers.can_drain = False; self.controller.reconcile()
        self.assertTrue(self.workers.running["tinyasr"])
        self.workers.can_drain = True; self.controller.reconcile(); self.assertFalse(self.workers.running["tinyasr"])
    def test_failed_identity_recheck_reopens_drained_worker(self):
        original = self.identity.read
        def fail(_=None): raise control.ControlError(503, "Identity unavailable")
        self.identity.read = fail
        with self.assertRaises(control.ControlError): self.controller._retire({"tinyasr": 0})
        self.assertIn(("drain", "tinyasr", False), self.workers.calls)
        self.assertTrue(self.workers.running["tinyasr"])
        self.identity.read = original
    def test_recent_completed_audio_defers_retirement(self):
        self.controller.grace = 10
        self.controller.unneeded_since["tinyasr"] = -1000
        original = self.workers.status
        self.workers.status = lambda name: {**original(name), "idle_seconds": 2}
        self.controller._retire({"tinyasr": 0})
        self.assertTrue(self.workers.running["tinyasr"])
        self.assertFalse(any(call[0] == "drain" for call in self.workers.calls))
    def test_failed_start_and_stale_selection_never_overwrite_preferences(self):
        before = copy.deepcopy(self.identity.users); self.workers.fail_start = True
        with self.assertRaises(control.ControlError): self.controller.select("1", "tinyasr", True, 0)
        self.assertEqual(self.identity.users, before)
        self.workers.fail_start = False
        with self.assertRaises(control.ControlError): self.controller.select("1", "tinyasr", True, 99)
        self.assertEqual(self.identity.users, before)

    def test_http_requires_derived_key_and_rejects_extra_fields(self):
        server = ThreadingHTTPServer(("127.0.0.1", 0), control.handler(self.controller, "control-private"))
        thread = threading.Thread(target=server.serve_forever, daemon=True); thread.start()
        self.addCleanup(server.server_close); self.addCleanup(server.shutdown)
        url = f"http://127.0.0.1:{server.server_port}/runtime"
        def call(payload, key):
            req = urllib.request.Request(url, data=json.dumps(payload).encode(), headers={"X-ASR-Control-Key": key})
            try:
                with urllib.request.urlopen(req) as response: return response.status, json.load(response)
            except urllib.error.HTTPError as error: return error.code, json.load(error)
        payload = {"user_id": "1", "backend": "tinyasr", "enabled": True, "revision": 0}
        self.assertEqual(call(payload, "wrong")[0], 401)
        self.assertEqual(call({**payload, "command": "stop everything"}, "control-private")[0], 422)
        self.assertEqual(call({**payload, "backend": "gipformer"}, "control-private")[0], 422)
        self.assertEqual(call({**payload, "backend": "viegem"}, "control-private")[0], 422)
        code, body = call(payload, "control-private")
        self.assertEqual(code, 200)
        self.assertEqual(body["account"]["backend"], "tinyasr")
        self.assertNotIn("control-private", str(body))

    def test_discord_sessions_hold_workers_and_unavailable_connector_fails_safe(self):
        root = Path(__file__).resolve().parents[3]
        spec = importlib.util.spec_from_file_location("deployment_stack", root / "deploy/compose/bin/stack.py")
        stack = importlib.util.module_from_spec(spec); spec.loader.exec_module(stack)
        selected = SimpleNamespace(config={"networks": {"tina": {"name": "test-net"}}}, env={},
            services={"discord-connector": {}, "admin-api": {"environment": {}}}, endpoint=lambda *_: "http://127.0.0.1:18101")
        workers = control.Workers(selected)
        with patch.dict("sys.modules", {"stack": stack}), patch.object(stack, "run", return_value=SimpleNamespace(returncode=0, stdout="")), \
             patch.object(control, "request_json", return_value={"sessions": 1}):
            self.assertTrue(workers.busy())
        with patch.dict("sys.modules", {"stack": stack}), patch.object(stack, "run", return_value=SimpleNamespace(returncode=0, stdout="")), \
             patch.object(control, "request_json", side_effect=control.ControlError(503, "unavailable")):
            self.assertTrue(workers.busy())

    def test_remote_tinyasr_credential_uses_db_settings_and_host_url_rewriting(self):
        selected = SimpleNamespace(
            services={"admin-api": {"environment": {"INTERNAL_API_SECRET": "internal"}}},
            endpoint=lambda name, port: "http://admin-api:8001" if name == "admin-api" else "",
        )
        workers = control.Workers(selected)
        db_reply = {"value": {"tinyasr_url": "https://asr.example.test:18008", "tinyasr_token": "tiny-db-secret"}}
        with patch.object(control, "request_json", return_value=db_reply):
            self.assertEqual(workers.endpoint("tinyasr"), "https://asr.example.test:18008")
            self.assertEqual(workers.credential("tinyasr"), "tiny-db-secret")
        with patch.object(control, "request_json", return_value={"value": {}}):
            self.assertEqual(workers.credential("tinyasr"), "")
        self.assertEqual(control._host_url("http://host.docker.internal:18008/v1"), "http://127.0.0.1:18008/v1")
        self.assertEqual(control._host_url("http://host.docker.internal.evil.test:18008"), "http://host.docker.internal.evil.test:18008")

    def test_unexpected_local_worker_raises_and_remote_health_requires_ok_status(self):
        selected_local = SimpleNamespace(
            services={"tinyasr": {}, "admin-api": {"environment": {}}},
            endpoint=lambda name, port: "http://127.0.0.1:18008",
        )
        with patch.object(control, "request_json", return_value={"model": {"asr_model": "other-model"}}):
            with self.assertRaises(control.ControlError):
                control.Workers(selected_local).status("tinyasr")

        selected_remote = SimpleNamespace(
            services={"admin-api": {"environment": {"TINA_TINYASR_URL": "https://asr.example.test"}}},
            endpoint=lambda name, port: "",
        )
        with patch.object(control, "request_json", side_effect=[control.ControlError(503, "no status"), {"status": "loading"}]):
            loading = control.Workers(selected_remote).status("tinyasr")
            self.assertFalse(loading["running"])
            self.assertFalse(loading["ready"])
        with patch.object(control, "request_json", side_effect=[control.ControlError(503, "no status"), {"status": "ok"}]):
            ready = control.Workers(selected_remote).status("tinyasr")
            self.assertTrue(ready["running"])
            self.assertTrue(ready["ready"])

    def test_ssrf_url_validation_pinned_dns_and_redirect_blocking(self):
        for bad in (
            "http://169.254.169.254/latest/meta-data",
            "http://169.254.170.2/v2/credentials",
            "http://[fd00:ec2::254]/latest/meta-data",
            "http://[::ffff:169.254.169.254]/latest",
            "http://metadata.google.internal./computeMetadata/v1",
            "http://2852039166/",
            "http://0xa9fea9fe/",
            "http://169.254.43518/",
            "http://0251.0376.0251.0376/",
            "file:///etc/passwd",
            "http://user:pass@gpu.example.test:8083",
            "http://gpu.example.test:notaport",
        ):
            with self.assertRaises(control.ControlError, msg=bad):
                control.validate_asr_url(bad, allow_loopback=True)

        for loopback_bad in ("http://127.0.0.1:8001", "http://[::1]:8001", "http://localhost:8001", "http://admin-api:8001"):
            with self.assertRaises(control.ControlError, msg=loopback_bad):
                control.validate_asr_url(loopback_bad, allow_loopback=False, blocked_hosts={"admin-api"})

        # DNS resolving to IMDS IPv4 or IPv6 must fail closed inside _resolve_pinned.
        for bad_ip in ("169.254.169.254", "fd00:ec2::254"):
            with patch.object(control.socket, "getaddrinfo", return_value=[(2, 1, 6, "", (bad_ip, 80))]):
                with self.assertRaises(control.ControlError, msg=bad_ip):
                    control._resolve_pinned("rebind.example.test", 80, allow_loopback=True)

        # Redirect responses must be rejected by request_json() (not followed).
        from http.server import BaseHTTPRequestHandler
        class _RedirectHandler(BaseHTTPRequestHandler):
            def do_GET(self):
                self.send_response(302)
                self.send_header("Location", "http://169.254.169.254/latest/meta-data")
                self.end_headers()
            def log_message(self, *args):
                pass
        srv = ThreadingHTTPServer(("127.0.0.1", 0), _RedirectHandler)
        th = threading.Thread(target=srv.serve_forever, daemon=True); th.start()
        self.addCleanup(srv.server_close); self.addCleanup(srv.shutdown)
        with self.assertRaises(control.ControlError) as ctx:
            control.request_json(f"http://127.0.0.1:{srv.server_port}/status", timeout=3)
        self.assertEqual(ctx.exception.status, 503)

    def test_controller_isolates_backend_status_control_error(self):
        class _FlakyPortWorkers(Workers):
            def status(self, name):
                raise control.ControlError(503, "Unexpected worker on ASR port")

        with tempfile.TemporaryDirectory() as d:
            ident = Identity()
            workers = _FlakyPortWorkers()
            ctrl = control.Controller(ident, workers, Path(d) / "state.json", "fixture", grace=0)
            st = ctrl.status("1")
            self.assertFalse(st["workers"]["tinyasr"]["running"])
            self.assertFalse(st["workers"]["tinyasr"]["ready"])
            ctrl.reconcile()
            self.assertIn("Could not check tinyasr", ctrl.last_error)

    def test_tinyasr_streaming_ws_activity_protects_idle_seconds(self):
        import time
        selected = SimpleNamespace(
            services={"tinyasr": {}, "admin-api": {"environment": {"TINA_TINYASR_TOKEN": "tok-tiny"}}},
            endpoint=lambda name, port: "http://127.0.0.1:18008" if name == "tinyasr" else "",
        )
        workers = control.Workers(selected)
        now_ms = int(time.time() * 1000)
        # Active WS connection with 0 HTTP requests -> idle_seconds MUST be 0
        with patch.object(control, "request_json", return_value={
            "model": {"asr_model": "TelegramMessenger/TinyASR", "device": "cpu"},
            "streaming": {"connections": 1, "active_streams": 2, "last_activity_ms": now_ms - 60_000},
            "recent": [],
        }):
            st_active = workers.status("tinyasr")
        self.assertTrue(st_active["ready"])
        self.assertEqual(st_active["idle_seconds"], 0)

        # Just-disconnected WS (2s ago) with 0 HTTP requests -> idle_seconds ~2s (respects grace window)
        with patch.object(control, "request_json", return_value={
            "model": {"asr_model": "TelegramMessenger/TinyASR", "device": "cpu"},
            "streaming": {"connections": 0, "active_streams": 0, "last_activity_ms": now_ms - 2_000},
            "recent": [],
        }):
            st_recent = workers.status("tinyasr")
        self.assertTrue(st_recent["ready"])
        self.assertLess(st_recent["idle_seconds"], 10)

    def test_url_suffix_normalization_tinyasr_host_rewrite_and_unconfigured_fail_fast(self):
        self.assertEqual(
            control.normalize_asr_base_url("http://tinyasr.tina-staging.local:8000/v1/audio/transcriptions/"),
            "http://tinyasr.tina-staging.local:8000",
        )
        self.assertEqual(
            control.normalize_asr_base_url("https://asr.example.test:18008/v1"),
            "https://asr.example.test:18008",
        )
        self.assertEqual(
            control._host_url(
                control.normalize_asr_base_url("http://tinyasr:8000/v1/audio/transcriptions"),
                tinyasr_host_port="19008",
            ),
            "http://127.0.0.1:19008",
        )
        selected_suffix = SimpleNamespace(
            services={"admin-api": {"environment": {"TINA_TINYASR_URL": "http://tinyasr:8000/v1/audio/transcriptions"}}},
            endpoint=lambda *_: "",
            env={"TINYASR_HOST_PORT": "19008"},
        )
        self.assertEqual(control.Workers(selected_suffix).endpoint("tinyasr"), "http://127.0.0.1:19008")
        self.assertEqual(
            control._host_url("http://tinyasr", tinyasr_host_port="18008"),
            "http://127.0.0.1:18008",
        )
        # Unconfigured tinyasr fails fast with 422 instead of waiting 15s for readiness.
        selected_empty = SimpleNamespace(
            services={"admin-api": {"environment": {}}},
            endpoint=lambda *_: "",
            env={},
        )
        with self.assertRaises(control.ControlError) as ctx:
            control.Workers(selected_empty).start("tinyasr")
        self.assertEqual(ctx.exception.status, 422)

        class _UnconfiguredIdentity(Identity):
            def read(self, user_id=None):
                return {"account": {"backend": None, "enabled": True, "revision": 0}, "counts": {}}

        with tempfile.TemporaryDirectory() as d:
            ctrl = control.Controller(_UnconfiguredIdentity(), Workers(), Path(d) / "state.json", "fixture", grace=0)
            st = ctrl.status("1")
            self.assertEqual(st["counts"], {})
            self.assertEqual(st["workers"], {})
            with self.assertRaises(control.ControlError) as sel_ctx:
                ctrl.select("1", "tinyasr", True, 0)
            self.assertEqual(sel_ctx.exception.status, 422)

        # AWS controller strips /v1/audio/transcriptions and /v1 before probing /status and /v1/audio/transcriptions.
        root = Path(__file__).resolve().parents[3]
        import sys
        added_paths = [str(BIN), str(root / "deploy/contracts/config.v1")]
        with patch.dict(os.environ, {"TINA_INTERNAL_API_SECRET": "aws-test-secret"}), \
             patch.object(sys, "path", added_paths + sys.path):
            aws_spec = importlib.util.spec_from_file_location("aws_asr_controller", root / "deploy/aws/asr-controller.py")
            aws_ctrl = importlib.util.module_from_spec(aws_spec)
            aws_spec.loader.exec_module(aws_ctrl)
        with patch.object(aws_ctrl, "request_json", return_value={
            "value": {
                "tinyasr_url": "http://tinyasr.tina-staging.local:8000/v1/audio/transcriptions",
                "tinyasr_token": "tok-aws",
            }
        }):
            url, token = aws_ctrl.RemoteWorkers().configuration("tinyasr")
        self.assertEqual(url, "http://tinyasr.tina-staging.local:8000")
        self.assertEqual(token, "tok-aws")
