"""Тесты agent.py без systemd и облака: архив генератора сверяется с sha256 до распаковки.
Запуск: python3 -I agent/test_agent.py (его же гоняет agent/agent.test.ts в `bun run test`)."""
import hashlib
import http.server
import importlib.util
import io
import os
import subprocess
import sys
import tarfile
import tempfile
import threading
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))


def load_agent(api_url):
    env = {"API_URL": api_url, "AGENT_TOKEN": "t", "REGION": "mow"}
    old = {k: os.environ.get(k) for k in env}
    os.environ.update(env)
    try:
        spec = importlib.util.spec_from_file_location("agent_under_test", os.path.join(HERE, "agent.py"))
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        return module
    finally:
        for k, v in old.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v


def bundle_bytes():
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as tar:
        for name, data in (("entrypoint.sh", b"#!/bin/sh\n"), ("capacitylab-engine", b"\x7fELF")):
            info = tarfile.TarInfo(name)
            info.size = len(data)
            tar.addfile(info, io.BytesIO(data))
    return buf.getvalue()


class Bundle(unittest.TestCase):
    def setUp(self):
        self.served = bundle_bytes()
        self.requests = []
        test = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                test.requests.append(self.path)
                self.send_response(200)
                self.end_headers()
                self.wfile.write(test.served)

            def log_message(self, *args):
                pass

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.agent = load_agent("https://edge.invalid")
        self.agent.API_URL = f"http://127.0.0.1:{self.server.server_port}"
        self.root = tempfile.mkdtemp()
        self.agent.BUNDLE_ROOT = self.root

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()

    def test_matching_sha_unpacks(self):
        sha = hashlib.sha256(self.served).hexdigest()
        target = self.agent.bundle_dir("v42", sha)
        self.assertTrue(os.access(os.path.join(target, "capacitylab-engine"), os.X_OK))
        self.assertEqual(self.requests, ["/agent/bundle/v42"])

    def test_tampered_bundle_is_refused_before_unpacking(self):
        sha = hashlib.sha256(self.served).hexdigest()
        self.served = self.served + b"tampered"
        with self.assertRaisesRegex(ValueError, "sha256"):
            self.agent.bundle_dir("v42", sha)
        self.assertEqual(os.listdir(self.root), [])

    def test_bad_tag_or_sha_never_reaches_the_network(self):
        for tag, sha in (("../etc", "0" * 64), ("v42", None), ("v42", "abc"), (None, "0" * 64)):
            with self.assertRaises(ValueError):
                self.agent.bundle_dir(tag, sha)
        self.assertEqual(self.requests, [])


JOB = {
    "id": "0f8fad5b-d9cb-469f-a165-70867728950e",
    "bundle": "v42",
    "bundle_sha256": "0" * 64,
    "env": {
        "JOB_URL": "https://api.example.com/runs/r_1/job",
        "RESULT_URL": "https://api.example.com/runs/r_1/result",
        "RUN_TOKEN": "abc_DEF-123",
        "MAX_SECONDS": "60",
    },
}


class StartJob(unittest.TestCase):
    """Юнит генератора без systemd: команда systemd-run перехвачена, EnvironmentFile прочитан до удаления."""

    def setUp(self):
        self.agent = load_agent("https://edge.invalid")
        self.agent.RUN_DIR = tempfile.mkdtemp()
        self.agent.bundle_dir = lambda tag, sha: "/opt/gen"
        self.commands = []
        self.env_text = None
        self.agent.subprocess = self

    def run(self, *args, **kwargs):
        # unittest зовёт run(result), start_job — subprocess.run(cmd, ...).
        if not args or not isinstance(args[0], list):
            return super().run(*args, **kwargs)
        self.commands.append(args[0])
        path = next(a for a in args[0] if a.startswith("EnvironmentFile=")).split("=", 1)[1]
        with open(path) as f:
            self.env_text = f.read()
        return subprocess.CompletedProcess(args[0], 0, "", "")

    def test_unit_gets_the_four_values_and_its_limits(self):
        self.agent.start_job(JOB)
        self.assertEqual(self.env_text.splitlines(), [f"{k}={v}" for k, v in JOB["env"].items()])
        command = self.commands[0]
        for name in ("MemoryMax=", "TasksMax=", "IPAddressDeny=", "RuntimeMaxSec=180"):
            self.assertTrue(any(arg.startswith(name) for arg in command), name)
        self.assertNotIn(JOB["env"]["RUN_TOKEN"], " ".join(command))
        self.assertEqual(os.listdir(self.agent.RUN_DIR), [])
        self.assertEqual(self.agent.finished, [])

    def test_foreign_name_or_bad_value_never_reaches_systemd(self):
        good = JOB["env"]
        for env in (
            {**good, "LD_PRELOAD": "/tmp/x.so"},
            {k: v for k, v in good.items() if k != "RUN_TOKEN"},
            {**good, "RUN_TOKEN": "abc\nLD_PRELOAD=/tmp/x.so"},
            {**good, "RUN_TOKEN": "abc\n"},
            {**good, "RUN_TOKEN": "abc\\"},
            {**good, "MAX_SECONDS": 60},
            {**good, "MAX_SECONDS": "soon"},
        ):
            self.agent.finished.clear()
            self.agent.start_job({**JOB, "env": env})
            self.assertEqual(self.agent.finished, [JOB["id"]], env)
        self.assertEqual(self.commands, [])

    def test_job_id_that_is_not_a_unit_name_is_refused(self):
        for job_id in ("../x", "a b", "a\n", "", None):
            with self.assertRaises(ValueError):
                self.agent.start_job({**JOB, "id": job_id})
        self.assertEqual(self.commands, [])


class ApiUrl(unittest.TestCase):
    def test_plain_http_api_url_stops_the_agent(self):
        env = {**os.environ, "API_URL": "http://edge.invalid", "AGENT_TOKEN": "t", "REGION": "mow"}
        result = subprocess.run([sys.executable, "-I", os.path.join(HERE, "agent.py")], env=env, capture_output=True, text=True, timeout=30)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("API_URL must be https://", result.stderr)


if __name__ == "__main__":
    unittest.main()
