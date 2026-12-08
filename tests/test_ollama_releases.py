"""Admin-only release discovery, digest verification and durable selection."""

import httpx
import pytest
from test_core import FakeDocker
from test_users import multiuser as multiuser

from llameros import ollama_releases as releases


def test_release_metadata(monkeypatch):
    def metadata(url):
        if url.endswith("/latest"):
            return {"tag_name": "v1.10.0", "draft": False, "prerelease": False}
        tag = url.rsplit("/", 1)[1]
        assert tag in {"1.10.0", "1.10.0-rocm"}
        return {"name": tag, "digest": "sha256:" + ("b" if tag.endswith("rocm") else "a") * 64}

    monkeypatch.setattr(releases, "metadata", metadata)
    pins = releases.resolve_images(releases.latest_version())
    assert pins.ollama_image.endswith("a" * 64) and pins.ollama_rocm_image.endswith("b" * 64)
    assert releases.newer("1.10.0", "1.9.9")
    monkeypatch.setattr(
        releases, "metadata", lambda url: {"tag_name": "v2.0.0", "prerelease": True}
    )
    with pytest.raises(ValueError):
        releases.latest_version()
    with pytest.raises(ValueError):
        releases.resolve_images("2.0.0")


def test_release_check_and_select(multiuser, monkeypatch):
    app, admin, user = multiuser
    url = "/api/ollama/version"
    version = "0.41.0"
    pins = releases.ReleasePins(
        version=version,
        ollama_image="ollama/ollama@sha256:" + "a" * 64,
        ollama_rocm_image="ollama/ollama@sha256:" + "b" * 64,
    )
    payload = {"version": version, "confirmed": True}
    path = app.state.store.path.parent / "ollama-release.json"
    monkeypatch.setattr(releases, "latest_version", lambda: version)
    monkeypatch.setattr(releases, "resolve_images", lambda v: pins)
    monkeypatch.setattr(FakeDocker, "api", lambda *a, **kw: {"version": "0.40.10"})
    assert user.get(url).status_code == user.post(url, json=payload).status_code == 403
    assert admin.get(url).json() == {
        "configured": "0.40.21",
        "running": "0.40.10",
        "latest": version,
        "update_available": True,
    }
    assert admin.post(url, json=payload, headers={"X-CSRF-Token": "wrong"}).status_code == 403
    assert admin.post(url, json={"version": version}).status_code == 400
    assert admin.post(url, json={**payload, "version": "0.30.0"}).status_code == 409
    assert admin.post(url, json=payload).status_code == 409  # runtime running
    monkeypatch.setattr(FakeDocker, "status", lambda self: {"running": False})
    app.state.jobs.job = {"state": "running"}
    assert admin.post(url, json=payload).status_code == 409
    assert not path.exists()
    app.state.jobs.job = {"state": "idle"}
    assert admin.post(url, json=payload).json() == {"version": version}
    assert releases.ReleasePins.model_validate_json(path.read_text()) == pins
    assert admin.get(url).json()["update_available"] is False
    assert admin.post(url, json=payload).status_code == 409

    def offline():
        raise httpx.ConnectError("private network details")

    monkeypatch.setattr(releases, "latest_version", offline)
    response = admin.get(url)
    assert response.status_code == 503 and "private" not in response.text
