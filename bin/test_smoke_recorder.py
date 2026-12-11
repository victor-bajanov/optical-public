# /// script
# requires-python = ">=3.11"
# dependencies = ["pytest", "httpx>=0.27"]
# ///
"""The provider-traffic recorder (card R1, SMOKE_RECORD_DIR).

With SMOKE_RECORD_DIR set, every exchange a provider client makes (Calendar,
Graph, Gmail, Graph mail, the direct Google token endpoint) is written raw to
that directory, one `calendar-mocks/exchange/v1` file per exchange, for
calendar-mocks' scrubber (`npm run scrub -- --in <dir>`). The worker's own
API is never recorded. The directory must be outside every git work tree,
and files are 0600 in a 0700 directory: raw captures hold live tokens and
must never be committed. Unset, nothing changes.
"""
import importlib.util, json, os, pathlib, stat, sys

import httpx
import pytest

_spec = importlib.util.spec_from_file_location(
    "smoke_lib", pathlib.Path(__file__).parent / "_smoke_lib.py"
)
assert _spec and _spec.loader
lib = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = lib
_spec.loader.exec_module(lib)


class FakeScheduler:
    """Stands in for SchedulerClient: the raw-token route is the worker's own
    API, so a recorder on a provider client must never see it."""

    def __init__(self):
        self.calls = 0

    def request(self, method, path, **kw):
        self.calls += 1
        return httpx.Response(200, json={"access_token": "tok-live"},
                              request=httpx.Request("GET", f"https://worker.test{path}"))


@pytest.fixture
def record_dir(tmp_path, monkeypatch):
    d = tmp_path / "captures"
    monkeypatch.setenv("SMOKE_RECORD_DIR", str(d))
    monkeypatch.delenv("SMOKE_TARGET", raising=False)
    # tmp_path is outside any git work tree; make sure the walk agrees.
    assert lib.git_work_tree_containing(d) is None
    return d


def _mock(handler):
    return httpx.MockTransport(handler)


def _assert_exchange_v1(raw: dict) -> None:
    """Mirrors calendar-mocks src/scrub/capture.ts parseExchange: the recorder's
    output must be accepted by the scrubber as is."""
    assert raw["format"] == "calendar-mocks/exchange/v1"
    for side in ("request", "response"):
        part = raw[side]
        assert isinstance(part, dict)
        for name, value in part["headers"].items():
            assert name == name.lower()
            assert isinstance(value, str) or (
                isinstance(value, list) and all(isinstance(x, str) for x in value))
        b = part["body"]
        assert b is None or (isinstance(b, dict) and list(b) == ["text"]
                             and isinstance(b["text"], str))
    assert isinstance(raw["request"]["method"], str)
    assert httpx.URL(raw["request"]["url"]).is_absolute_url
    assert isinstance(raw["response"]["status"], int)


def _captures(d: pathlib.Path) -> list[dict]:
    out = [json.loads(p.read_text()) for p in sorted(d.glob("*.json"))]
    for c in out:
        _assert_exchange_v1(c)
    return out


def _install(monkeypatch, handler):
    """Every provider client builds its httpx.Client through
    provider_http_client; point its inner transport at a mock."""
    real = lib.provider_http_client

    def wrapped(*, timeout=30.0, transport=None, environ=None):
        return real(timeout=timeout, transport=transport or _mock(handler), environ=environ)

    monkeypatch.setattr(lib, "provider_http_client", wrapped)


# --- unset: zero behaviour change -------------------------------------------

def test_unset_builds_a_plain_client(monkeypatch, tmp_path):
    monkeypatch.delenv("SMOKE_RECORD_DIR", raising=False)
    inner = _mock(lambda r: httpx.Response(204))
    c = lib.provider_http_client(transport=inner)
    assert c._transport is inner
    assert c.timeout == httpx.Timeout(30.0)
    plain = lib.provider_http_client()
    assert isinstance(plain._transport, httpx.HTTPTransport)


def test_empty_is_unset(monkeypatch):
    monkeypatch.setenv("SMOKE_RECORD_DIR", "")
    inner = _mock(lambda r: httpx.Response(204))
    assert lib.provider_http_client(transport=inner)._transport is inner


def test_every_provider_client_uses_the_factory(monkeypatch, tmp_path):
    monkeypatch.delenv("SMOKE_RECORD_DIR", raising=False)
    seen = []
    real = lib.provider_http_client

    def spy(**kw):
        seen.append(kw)
        return real(**kw)

    monkeypatch.setattr(lib, "provider_http_client", spy)
    s = FakeScheduler()
    lib.CalendarClient(s)
    lib.GraphCalendarClient(s)
    lib.GmailClient(s)
    lib.GraphMailClient(s)
    lib.DirectGoogleCalendarClient(lib.DirectGoogleCredential("r", "c", "s"))
    assert len(seen) == 5


# --- recording ---------------------------------------------------------------

def test_records_a_calendar_exchange_in_the_capture_format(monkeypatch, record_dir):
    def handler(request):
        assert request.headers["authorization"] == "Bearer tok-live"
        return httpx.Response(200, json={"items": [{"id": "e1"}]},
                              headers=[("x-multi", "a"), ("x-multi", "b")])

    _install(monkeypatch, handler)
    sched = FakeScheduler()
    cal = lib.CalendarClient(sched)
    events = cal.list_events("2026-11-16T00:00:00Z", "2026-11-23T00:00:00Z")
    assert events == [{"id": "e1"}]          # the caller still gets the body
    assert sched.calls == 1                   # the /v1 token fetch happened...
    caps = _captures(record_dir)
    assert len(caps) == 1                     # ...and was not recorded
    c = caps[0]
    assert c["format"] == "calendar-mocks/exchange/v1"
    assert c["request"]["method"] == "GET"
    assert c["request"]["url"].startswith("https://www.googleapis.com/calendar/v3/calendars/primary/events?")
    assert "timeMin=2026-11-16" in c["request"]["url"]
    assert c["request"]["headers"]["authorization"] == "Bearer tok-live"
    assert c["request"]["body"] is None
    assert c["response"]["status"] == 200
    assert c["response"]["headers"]["x-multi"] == ["a", "b"]
    assert json.loads(c["response"]["body"]["text"]) == {"items": [{"id": "e1"}]}
    assert isinstance(c["seq"], int) and isinstance(c["recorded_at"], str)


def test_records_request_bodies_and_each_retry(monkeypatch, record_dir):
    calls = []

    def handler(request):
        calls.append(request)
        if len(calls) == 1:
            return httpx.Response(401, json={"error": "expired"})
        return httpx.Response(200, json={"id": "new"})

    _install(monkeypatch, handler)
    cal = lib.GraphCalendarClient(FakeScheduler())
    r = cal._authed("POST", f"{lib.GRAPH_BASE}/me/events", json={"subject": "x"})
    assert r.json() == {"id": "new"}
    caps = _captures(record_dir)
    assert [c["response"]["status"] for c in caps] == [401, 200]
    assert [c["seq"] for c in caps] == sorted(c["seq"] for c in caps)
    assert json.loads(caps[0]["request"]["body"]["text"]) == {"subject": "x"}
    assert "prefer" in caps[1]["request"]["headers"]


def test_records_the_direct_google_token_exchange(monkeypatch, record_dir):
    def handler(request):
        if request.url.host == "oauth2.googleapis.com":
            return httpx.Response(200, json={"access_token": "tok-direct"})
        return httpx.Response(200, json={"items": []})

    cal = lib.DirectGoogleCalendarClient(lib.DirectGoogleCredential("r", "c", "s"),
                                         transport=_mock(handler))
    cal.list_events("2026-11-16T00:00:00Z", "2026-11-23T00:00:00Z")
    caps = _captures(record_dir)
    assert [httpx.URL(c["request"]["url"]).host for c in caps] == [
        "oauth2.googleapis.com", "www.googleapis.com"]
    assert "grant_type=refresh_token" in caps[0]["request"]["body"]["text"]


def test_records_gmail_and_graph_mail(monkeypatch, record_dir):
    _install(monkeypatch, lambda r: httpx.Response(200, json={"messages": [], "value": []}))
    lib.GmailClient(FakeScheduler()).list_messages("in:sent")
    lib.GraphMailClient(FakeScheduler()).list_sent_since(0)
    hosts = [httpx.URL(c["request"]["url"]).host for c in _captures(record_dir)]
    assert hosts == ["gmail.googleapis.com", "graph.microsoft.com"]


def test_streamed_response_body_is_captured_and_still_readable(record_dir):
    def chunks():
        yield b'{"a":'
        yield b' 1}'

    inner = _mock(lambda r: httpx.Response(200, stream=httpx.ByteStream(b"".join(chunks()))))
    c = lib.provider_http_client(transport=inner)
    with c.stream("GET", "https://graph.microsoft.com/v1.0/me") as r:
        assert b"".join(r.iter_bytes()) == b'{"a": 1}'
    assert _captures(record_dir)[0]["response"]["body"] == {"text": '{"a": 1}'}


def test_drops_encoding_headers_the_decoded_body_no_longer_matches(record_dir):
    import gzip
    payload = b'{"items": []}'
    packed = gzip.compress(payload)
    inner = _mock(lambda r: httpx.Response(
        200, content=packed,
        headers={"content-encoding": "gzip", "content-length": str(len(packed)),
                 "content-type": "application/json"}))
    c = lib.provider_http_client(transport=inner)
    assert c.get("https://www.googleapis.com/calendar/v3/x").json() == {"items": []}
    cap = _captures(record_dir)[0]
    assert cap["response"]["body"] == {"text": payload.decode()}
    assert "content-encoding" not in cap["response"]["headers"]
    assert "content-length" not in cap["response"]["headers"]
    assert cap["response"]["headers"]["content-type"] == "application/json"


def test_streamed_request_body_is_captured_and_still_sent(record_dir):
    got = []

    def handler(request):
        got.append(request.read())
        return httpx.Response(204)

    c = lib.provider_http_client(transport=_mock(handler))
    c.post("https://www.googleapis.com/upload", content=iter([b"ab", b"cd"]))
    assert got == [b"abcd"]
    cap = _captures(record_dir)[0]
    assert cap["request"]["body"] == {"text": "abcd"}
    assert cap["response"]["body"] is None


def test_never_records_the_worker_api(record_dir):
    c = lib.provider_http_client(transport=_mock(lambda r: httpx.Response(200, json={})))
    c.get("https://scheduler.example.com/v1/calendar-access-token")
    c.get("http://127.0.0.1:9999/v1/whoami")
    assert _captures(record_dir) == []
    c.get("https://graph.microsoft.com/v1.0/me")   # /v1.0 is Graph, not the worker
    assert len(_captures(record_dir)) == 1


# --- the directory guard -----------------------------------------------------

def test_files_are_0600_in_a_0700_dir(record_dir):
    c = lib.provider_http_client(transport=_mock(lambda r: httpx.Response(204)))
    c.get("https://www.googleapis.com/calendar/v3/x")
    assert stat.S_IMODE(record_dir.stat().st_mode) == 0o700
    (f,) = record_dir.glob("*.json")
    assert stat.S_IMODE(f.stat().st_mode) == 0o600


def test_file_names_sort_in_capture_order(record_dir):
    c = lib.provider_http_client(transport=_mock(lambda r: httpx.Response(204)))
    for i in range(12):
        c.get(f"https://www.googleapis.com/calendar/v3/x{i}")
    names = sorted(p.name for p in record_dir.glob("*.json"))
    urls = [json.loads((record_dir / n).read_text())["request"]["url"] for n in names]
    assert urls == [f"https://www.googleapis.com/calendar/v3/x{i}" for i in range(12)]


def test_refuses_a_dir_inside_a_git_work_tree(tmp_path, monkeypatch):
    repo = tmp_path / "repo"
    (repo / ".git").mkdir(parents=True)
    target = repo / "deep" / "captures"
    monkeypatch.setenv("SMOKE_RECORD_DIR", str(target))
    with pytest.raises(SystemExit, match="git work tree"):
        lib.provider_http_client()
    assert not target.exists()


def test_refuses_a_dir_inside_a_git_worktree_checkout(tmp_path, monkeypatch):
    # A linked worktree's .git is a file, not a directory.
    repo = tmp_path / "wt"
    repo.mkdir()
    (repo / ".git").write_text("gitdir: /elsewhere\n")
    monkeypatch.setenv("SMOKE_RECORD_DIR", str(repo / "captures"))
    with pytest.raises(SystemExit, match="git work tree"):
        lib.provider_http_client()


# promote.py verifies the public tree in a plain copy (no .git), where this
# checkout is not a work tree; the absolute-path case below always runs.
@pytest.mark.skipif(lib.git_work_tree_containing(pathlib.Path(__file__).parent) is None,
                    reason="this checkout is not a git work tree (a release verify copy)")
def test_refuses_this_repo(monkeypatch):
    monkeypatch.setenv("SMOKE_RECORD_DIR", str(pathlib.Path(__file__).parent / "captures"))
    with pytest.raises(SystemExit, match="git work tree"):
        lib.provider_http_client()


def test_refuses_an_absolute_path_inside_a_repo(tmp_path, monkeypatch):
    (tmp_path / "repo" / ".git").mkdir(parents=True)
    monkeypatch.setenv("SMOKE_RECORD_DIR", str(tmp_path / "repo" / "deep" / "captures"))
    with pytest.raises(SystemExit, match="git work tree"):
        lib.provider_http_client()


def test_refuses_a_relative_path_into_a_repo(tmp_path, monkeypatch):
    (tmp_path / "repo" / ".git").mkdir(parents=True)
    monkeypatch.chdir(tmp_path / "repo")
    monkeypatch.setenv("SMOKE_RECORD_DIR", "captures")
    with pytest.raises(SystemExit, match="git work tree"):
        lib.provider_http_client()


def test_refuses_a_symlink_into_a_git_repo(tmp_path, monkeypatch):
    import subprocess
    repo = tmp_path / "repo"
    repo.mkdir()
    subprocess.run(["git", "init", "-q", str(repo)], check=True)
    (repo / "captures").mkdir(mode=0o700)
    os.chmod(repo / "captures", 0o700)
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "link").symlink_to(repo / "captures")
    monkeypatch.setenv("SMOKE_RECORD_DIR", str(outside / "link"))
    with pytest.raises(SystemExit, match="git work tree"):
        lib.provider_http_client()
    # A symlinked parent, with the target dir not yet created, too.
    (outside / "parent").symlink_to(repo)
    monkeypatch.setenv("SMOKE_RECORD_DIR", str(outside / "parent" / "new"))
    with pytest.raises(SystemExit, match="git work tree"):
        lib.provider_http_client()
    assert not (repo / "new").exists()


def test_refuses_an_existing_dir_others_can_read(tmp_path, monkeypatch):
    d = tmp_path / "open"
    d.mkdir(mode=0o755)
    os.chmod(d, 0o755)
    monkeypatch.setenv("SMOKE_RECORD_DIR", str(d))
    with pytest.raises(SystemExit, match="chmod 700"):
        lib.provider_http_client()


def test_accepts_an_existing_0700_dir(tmp_path, monkeypatch):
    d = tmp_path / "mine"
    d.mkdir(mode=0o700)
    os.chmod(d, 0o700)
    monkeypatch.setenv("SMOKE_RECORD_DIR", str(d))
    c = lib.provider_http_client(transport=_mock(lambda r: httpx.Response(204)))
    c.get("https://graph.microsoft.com/v1.0/me")
    assert len(list(d.glob("*.json"))) == 1


# --- live targets only (plan item 14) ----------------------------------------

def test_refuses_to_record_the_local_fake(tmp_path, monkeypatch):
    # Recording the fake would feed its shape tests its own output.
    d = tmp_path / "captures"
    monkeypatch.setenv("SMOKE_RECORD_DIR", str(d))
    monkeypatch.setenv("SMOKE_TARGET", "local")
    with pytest.raises(SystemExit, match="live targets only"):
        lib.provider_http_client(transport=_mock(lambda r: httpx.Response(204)))
    assert not d.exists()


def test_local_target_without_a_record_dir_is_unchanged(monkeypatch):
    monkeypatch.delenv("SMOKE_RECORD_DIR", raising=False)
    monkeypatch.setenv("SMOKE_TARGET", "local")
    inner = _mock(lambda r: httpx.Response(204))
    assert lib.provider_http_client(transport=inner)._transport is inner


if __name__ == "__main__":
    sys.exit(pytest.main([__file__, *sys.argv[1:]]))


def test_redacts_the_refresh_token_and_client_secret_in_a_recorded_form(record_dir):
    from urllib.parse import parse_qs
    seen = []

    def handler(request):
        if request.url.host == "oauth2.googleapis.com":
            seen.append(parse_qs(request.read().decode()))
            return httpx.Response(200, json={"access_token": "tok-direct"})
        return httpx.Response(200, json={"items": []})

    cal = lib.DirectGoogleCalendarClient(
        lib.DirectGoogleCredential("live-refresh-x", "cid", "live-secret-y"),
        transport=_mock(handler))
    cal.list_events("2026-11-16T00:00:00Z", "2026-11-23T00:00:00Z")
    # The upstream request is unchanged: the handler got the real values.
    assert seen[0]["refresh_token"] == ["live-refresh-x"]
    assert seen[0]["client_secret"] == ["live-secret-y"]
    raw = "".join(p.read_text() for p in sorted(record_dir.glob("*.json")))
    assert "live-refresh-x" not in raw
    assert "live-secret-y" not in raw
    form = parse_qs(_captures(record_dir)[0]["request"]["body"]["text"])
    assert form["refresh_token"] == ["REDACTED"]
    assert form["client_secret"] == ["REDACTED"]
    assert form["grant_type"] == ["refresh_token"]
    assert form["client_id"] == ["cid"]
