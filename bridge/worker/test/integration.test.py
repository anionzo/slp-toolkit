#!/usr/bin/env python3
import hashlib
import hmac
import json
import os
import shutil
import signal
import socket
import subprocess
import tempfile
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
HMAC_SECRET = "integration-hmac-secret"
API_TOKEN = "Integration-Token-123"


def free_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


class WebhookServer:
    def __init__(self):
        self.records = []
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                length = int(self.headers.get("content-length", "0"))
                body = self.rfile.read(length).decode("utf-8")
                outer.records.append({"headers": dict(self.headers), "body": json.loads(body)})
                self.send_response(200)
                self.send_header("content-type", "application/json")
                self.end_headers()
                self.wfile.write(b'{"ok":true}')

            def log_message(self, *_args):
                pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def close(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=3)


def request(method, url, body=None, headers=None, timeout=5):
    data = None if body is None else json.dumps(body, separators=(",", ":")).encode("utf-8")
    req = urllib.request.Request(url, data=data, method=method, headers=headers or {})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as err:
        raw = err.read().decode("utf-8")
        try:
            payload = json.loads(raw)
        except json.JSONDecodeError:
            payload = {"raw": raw}
        return err.code, payload


def post_event(base_url, event_id, project, task_id, agent_id):
    payload = {
        "event_id": event_id,
        "task_id": task_id,
        "agent_id": agent_id,
        "project": project,
        "outcome": "completed",
        "summary": f"result for {project}/{task_id}",
        "origin": "user",
        "ts": int(time.time()),
    }
    raw = json.dumps(payload, separators=(",", ":"))
    timestamp = str(payload["ts"])
    signature = hmac.new(HMAC_SECRET.encode(), f"{timestamp}.{raw}".encode(), hashlib.sha256).hexdigest()
    return request(
        "POST",
        f"{base_url}/events",
        body=payload,
        headers={
            "content-type": "application/json",
            "x-slp-timestamp": timestamp,
            "x-slp-signature": f"sha256={signature}",
        },
    )


def main():
    webhook = WebhookServer()
    tmp = tempfile.mkdtemp(prefix="slp-bridge-test-")
    worker = None
    log_path = Path(tmp) / "wrangler.log"
    try:
        hooks = {
            "bot-a": {"url": f"http://127.0.0.1:{webhook.port}/bot-a", "token": "bot-a-token"},
            "bot-b": {"url": f"http://127.0.0.1:{webhook.port}/bot-b", "token": "bot-b-token"},
        }
        env_path = Path(tmp) / "test.env"
        env_path.write_text(
            "\n".join(
                [
                    f"SLP_HMAC_SECRET={HMAC_SECRET}",
                    f"BRIDGE_API_TOKEN={API_TOKEN}",
                    f"BOT_WEBHOOKS_JSON='{json.dumps(hooks, separators=(',', ':'))}'",
                    "ALLOWED_PROJECTS=project-a,project-b",
                ]
            )
            + "\n",
            encoding="utf-8",
        )

        subprocess.run(
            [
                "npx",
                "wrangler",
                "d1",
                "execute",
                "slp-bridge",
                "--local",
                "--file=./schema.sql",
                f"--persist-to={tmp}/state",
            ],
            cwd=ROOT,
            check=True,
            stdout=subprocess.DEVNULL,
        )

        port = free_port()
        base_url = f"http://127.0.0.1:{port}"
        log_file = open(log_path, "w", encoding="utf-8")
        worker = subprocess.Popen(
            [
                "npx",
                "wrangler",
                "dev",
                "--local",
                f"--port={port}",
                "--inspector-port=0",
                f"--persist-to={tmp}/state",
                f"--env-file={env_path}",
            ],
            cwd=ROOT,
            stdout=log_file,
            stderr=subprocess.STDOUT,
            start_new_session=True,
        )

        healthy = False
        for _ in range(80):
            if worker.poll() is not None:
                break
            try:
                with urllib.request.urlopen(f"{base_url}/health", timeout=1) as resp:
                    healthy = resp.status == 200
                    if healthy:
                        break
            except Exception:
                time.sleep(0.25)
        if not healthy:
            raise RuntimeError(f"wrangler did not become healthy:\n{log_path.read_text(errors='replace')[-4000:]}")

        auth = {"authorization": f"Bearer {API_TOKEN}", "content-type": "application/json"}
        status, body = request(
            "POST",
            f"{base_url}/tasks/register",
            {"task_id": "shared-task", "agent_id": "agent-a", "project": "project-a", "bot_id": "bot-a"},
            auth,
        )
        assert (status, body.get("ok")) == (200, True), (status, body)

        status, body = request(
            "POST",
            f"{base_url}/tasks/register",
            {"task_id": "shared-task", "agent_id": "evil", "project": "project-a", "bot_id": "bot-b"},
            auth,
        )
        assert status == 409, (status, body)

        status, body = request(
            "POST",
            f"{base_url}/tasks/register",
            {"task_id": "shared-task", "agent_id": "agent-b", "project": "project-b", "bot_id": "bot-b"},
            auth,
        )
        assert (status, body.get("ok")) == (200, True), (status, body)

        raw_body = json.dumps(
            {
                "event_id": "event-project-a",
                "task_id": "shared-task",
                "agent_id": "agent-a",
                "project": "project-a",
                "outcome": "completed",
                "summary": "project A result",
                "origin": "user",
                "ts": int(time.time()),
            },
            separators=(",", ":"),
        )
        timestamp = str(int(time.time()))
        signature = hmac.new(HMAC_SECRET.encode(), f"{timestamp}.{raw_body}".encode(), hashlib.sha256).hexdigest()
        req = urllib.request.Request(
            f"{base_url}/events",
            data=raw_body.encode(),
            method="POST",
            headers={
                "content-type": "application/json",
                "x-slp-timestamp": timestamp,
                "x-slp-signature": f"sha256={signature}",
            },
        )
        with urllib.request.urlopen(req, timeout=5) as resp:
            body = json.loads(resp.read().decode())
        assert body.get("delivery", {}).get("status") == "DELIVERED", body
        assert len(webhook.records) == 1
        first_headers = {key.lower(): value for key, value in webhook.records[0]["headers"].items()}
        assert first_headers.get("authorization") == "Bearer bot-a-token"
        assert webhook.records[0]["body"]["project"] == "project-a"

        status, body = post_event(base_url, "event-project-a", "project-a", "shared-task", "agent-a")
        assert body.get("dedup") is True, (status, body)
        assert len(webhook.records) == 1, "deduped ingress event must not call webhook again"

        status, body = post_event(base_url, "event-project-b", "project-b", "shared-task", "agent-b")
        assert body.get("delivery", {}).get("status") == "DELIVERED", (status, body)
        assert len(webhook.records) == 2
        second_headers = {key.lower(): value for key, value in webhook.records[1]["headers"].items()}
        assert second_headers.get("authorization") == "Bearer bot-b-token"
        assert webhook.records[1]["body"]["project"] == "project-b"

        status, body = request("GET", f"{base_url}/tasks/project-a/shared-task", headers=auth)
        assert (status, body.get("task", {}).get("project")) == (200, "project-a"), (status, body)

        print("worker integration checks ok")
    finally:
        if worker and worker.poll() is None:
            os.killpg(worker.pid, signal.SIGTERM)
            try:
                worker.wait(timeout=5)
            except subprocess.TimeoutExpired:
                os.killpg(worker.pid, signal.SIGKILL)
        webhook.close()
        shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    main()
