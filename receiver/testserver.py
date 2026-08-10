#!/usr/bin/env python3
"""Throwaway receiver for testing the extension end to end.

Runs the real SessionKeeper and blueprint against a scratch jar, logs every
event in plain language, and touches the session on a short timer so you can
watch the keepalive work instead of waiting six hours. No ntfy, no side effects
on a jar any real deployment is using.

    COOKIE_BROKER_TOKEN=test-token python3 testserver.py

Then point the extension's "Ingest URL" at http://localhost:8099/auth/ingest
and set the same token.
"""

import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from cookie_broker import SessionKeeper, SiteConfig, make_blueprint  # noqa: E402

PORT = int(os.environ.get("PORT", "8099"))
STATE = os.environ.get("STATE_DIR", os.path.expanduser("~/.cookie-broker-test"))
KEEPALIVE = int(os.environ.get("KEEPALIVE_SECONDS", "120"))

os.makedirs(STATE, exist_ok=True)
os.environ.setdefault("COOKIE_BROKER_TOKEN", "test-token")


def log(msg: str) -> None:
    print(f"[{time.strftime('%H:%M:%S')}] {msg}", flush=True)


qobuz = SessionKeeper(
    SiteConfig(
        name="qobuz",
        jar_path=os.path.join(STATE, "qobuz_jar.json"),
        legacy_header_path=os.path.join(STATE, "qobuz_cookie.txt"),
        probe_url="https://www.qobuz.com/profile/downloads/track",
        keepalive_seconds=KEEPALIVE,
        on_dead=None,  # no alerting during a test
    )
)

# Wrap ingest and touch purely so the terminal narrates what is happening.
_ingest, _touch = qobuz.ingest, qobuz.touch


def ingest(header: str):
    names = [p.split("=", 1)[0].strip() for p in header.split(";") if "=" in p]
    log(f"INGEST  {len(names)} cookies: {', '.join(names[:8])}{' ...' if len(names) > 8 else ''}")
    result = _ingest(header)
    verdict = result["session"].upper()
    log(f"PROBE   {verdict}  ({result['detail']})")
    if verdict == "LIVE":
        log("        ^ your real Qobuz session reached the purchases page.")
    return result


def touch():
    alive = _touch()
    log(f"KEEPALIVE {'live' if alive else 'DEAD'}")
    return alive


qobuz.ingest, qobuz.touch = ingest, touch

from flask import Flask  # noqa: E402

app = Flask(__name__)
app.register_blueprint(make_blueprint({"qobuz": qobuz}))

if __name__ == "__main__":
    log(f"listening on http://localhost:{PORT}")
    log(f"token       {os.environ['COOKIE_BROKER_TOKEN']}")
    log(f"jar         {os.path.join(STATE, 'qobuz_jar.json')}")
    log(f"keepalive   every {KEEPALIVE}s")
    log("waiting for the extension to push...")
    qobuz.start_keepalive()
    # threaded=False keeps request handling serialized, matching how the real
    # app must behave around a session that may rotate.
    app.run(host="127.0.0.1", port=PORT, threaded=False, debug=False)
