"""FastAPI composition root for Llameros dashboards, authorization, jobs, and gateway installation."""

import asyncio
import copy
import hashlib
import json
import logging
import re
import secrets
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager, suppress
from dataclasses import replace
from functools import partial
from pathlib import Path
from typing import Literal
from urllib.parse import urlsplit

import httpx
from fastapi import Depends, FastAPI, HTTPException, Request, Response
from fastapi.exception_handlers import request_validation_exception_handler
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field
from starlette.concurrency import run_in_threadpool

from . import ollama_releases as releases
from .auth import COOKIE, Sessions, account_available, verify_password
from .benchmark import measure
from .benchmark_exchange import (
    ShareConfirmation,
    SharedBenchmark,
    SharingSettings,
    UploadReceipt,
    benchmark_profile,
    exchange,
    hardware_profile,
    inspect_server_certificate,
    rank_matches,
    shareable,
    upload_failure,
)
from .body_limits import BodyLimits
from .catalog import Catalog, validate_model
from .config import Settings, current_user
from .diagnostics import ModelPullError, diagnostic
from .docker import DockerError
from .gateway import PREFIX, install_gateway
from .hardware import assess_fit, snapshot
from .model_storage import write_json
from .ollama_settings import OllamaSettings, keep_alive_value
from .runtime_transport import close_relays
from .runtimes import Runtimes
from .scheduling import InferenceScheduler, SchedulerSettings
from .storage import Store
from .tls import public_certificate
from .users import Users, UserUpdate

log = logging.getLogger(__name__)


class Login(BaseModel):
    """Bounded PAM username/password payload; credentials are never persisted."""

    username: str = Field(min_length=1, max_length=256)
    password: str = Field(min_length=1, max_length=1024)


class ActivityAcknowledgement(BaseModel):
    failures: int = Field(ge=0, le=2**63 - 1, strict=True)


class ModelRequest(BaseModel):
    """Validated lifecycle model selection with an optional hardware target."""

    model: str = Field(min_length=1, max_length=210)
    target: str = Field(default="", max_length=80, pattern=r"^[a-z0-9-]*$")


class ModelActionRequest(ModelRequest):
    """Multi-device selection is available only for model loads."""

    targets: list[str] = Field(default_factory=list, max_length=100)


class GenerateRequest(ModelRequest):
    """Admin playground prompt and bounded output budget for a loaded model."""

    prompt: str = Field(min_length=1, max_length=32000)
    max_tokens: int = Field(default=256, ge=1, le=4096)


class StorageRequest(BaseModel):
    """Requested model directory and explicit destructive-container-recreation confirmation."""

    directory: str = Field(default="", max_length=4096)
    confirmed: bool = False


class ActionError(BaseModel):
    """Bounded dashboard action/error metadata for content-free activity reporting."""

    action: str = Field(min_length=1, max_length=300)
    message: str = Field(min_length=1, max_length=2000)


class DockerRestartRequest(BaseModel):
    confirmed: bool = Field(default=False, strict=True)


class Jobs:
    """Single-worker lifecycle execution coordinated with per-device inference reservations."""

    def __init__(self, store: Store, parallel=2):
        """Initialize the lifecycle executor, shared coordination lock, and inference scheduler."""
        self.store = store
        self.pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix="llameros-job")
        self.lock = threading.Lock()
        self.job = {"state": "idle"}
        self.scheduler = InferenceScheduler(self, parallel=parallel)
        self.benchmark_stop = threading.Event()

    def status(self):
        """Return a dashboard status snapshot without exposing mutable internal job state."""
        with self.lock:
            return copy.deepcopy(self.job)

    def submit(self, action, model, function, targets=None):
        """Reserve lifecycle work and return an acceptance flag and job ID, rejecting conflicts.

        The worker publishes progress and terminal state and records content-free events;
        targets=None reserves all devices.
        """
        with self.lock:
            if (
                self.job["state"] == "running" and self.job.get("action") != "api-inference"
            ) or self.scheduler.conflicts(targets):
                raise HTTPException(409, "Another lifecycle or inference job is running")
            self.job = {
                "state": "running",
                "action": action,
                "model": model,
                "started": time.time(),
                "progress": {"status": "Preparing operation"},
                "targets": sorted(targets) if targets is not None else None,
                "job_id": secrets.token_hex(16),
            }
            job_id = self.job["job_id"]
            if action == "benchmark":
                self.benchmark_stop.clear()

        def progress(value):
            """Merge worker progress into job state while retaining per-layer download observations."""
            with self.lock:
                value = dict(value)
                layer_id = value.get("id") or value.get("digest")
                if layer_id:
                    layers = self.job.setdefault("layers", {})
                    phase = value.get("phase", "model-download")
                    key = f"{phase}:{layer_id}:{'extract' if 'extract' in value.get('status', '').lower() else 'download'}"
                    previous = layers.get(key, {})
                    layers[key] = {
                        **previous,
                        **{name: item for name, item in value.items() if item is not None},
                    }
                    value["layers"] = list(layers.values())
                self.job["progress"] = value

        def work():
            """Execute the enclosing lifecycle operation in the worker and publish progress/results."""
            try:
                self.store.event(f"{action}:started", model)
                result = function(progress)
                self.store.event(f"{action}:completed", model)
                with self.lock:
                    self.job.update(
                        state="completed",
                        result=result,
                        finished=time.time(),
                        progress={"status": "Completed", "completed": 1, "total": 1},
                    )
            except Exception as exc:
                log.warning("Job %s failed [%s]", action, type(exc).__name__)
                error = diagnostic(exc)
                # Keep the job reserved until its terminal event is committed,
                # just as on success: observers must not see a failure without its log.
                self.store.event(f"{action}:failed", model, error)
                with self.lock:
                    self.job.update(state="failed", error=error, finished=time.time())

        self.pool.submit(work)
        return {"accepted": True, "job_id": job_id}


def create_app(
    settings: Settings | None = None,
    *,
    docker=None,
    catalog=None,
    authenticator=None,
    hardware_provider=None,
    sampling=True,
    gateway_transport=None,
    account_checker=None,
) -> FastAPI:
    """Compose the HTTPS dashboard, authorization, telemetry, runtime services, and inference gateway.

    Optional collaborators support offline tests; sampling controls background hardware
    collection. Returns a configured FastAPI application.
    """
    cfg = settings or Settings()
    cfg.prepare()
    release_path = cfg.state_dir / "ollama-release.json"
    configured_version = None
    if release_path.exists():
        pins = releases.ReleasePins.model_validate_json(release_path.read_text())
        cfg = replace(cfg, **pins.images())
        configured_version = pins.version
    elif (cfg.ollama_image, cfg.ollama_rocm_image) == (
        Settings.ollama_image,
        Settings.ollama_rocm_image,
    ):
        configured_version = "0.40.21"
    scheduler_path = cfg.state_dir / "scheduler.json"
    scheduler_policy = (
        SchedulerSettings.model_validate(
            {
                **{
                    name: getattr(cfg, name)
                    for name in SchedulerSettings.model_fields
                    if name != "confirmed"
                },
                **json.loads(scheduler_path.read_text()),
            }
        )
        if scheduler_path.exists()
        else SchedulerSettings(
            **{
                name: getattr(cfg, name)
                for name in SchedulerSettings.model_fields
                if name != "confirmed"
            }
        )
    )
    cfg = replace(
        cfg,
        ollama_num_parallel=scheduler_policy.ollama_num_parallel,
        max_loaded_models=scheduler_policy.max_loaded_models,
    )
    ollama_path = cfg.state_dir / "ollama.json"
    ollama_policy = (
        OllamaSettings.model_validate(
            {
                **{
                    name: getattr(cfg, name)
                    for name in OllamaSettings.model_fields
                    if name != "confirmed"
                },
                **json.loads(ollama_path.read_text()),
            }
        )
        if ollama_path.exists()
        else OllamaSettings(
            **{
                name: getattr(cfg, name)
                for name in ("ollama_keep_alive", "ollama_flash_attention", "ollama_kv_cache_type")
            }
        )
    )
    cfg = replace(cfg, **ollama_policy.model_dump())
    sharing_path = cfg.state_dir / "benchmark-sharing.json"
    sharing_policy = (
        SharingSettings.model_validate(
            {**cfg.benchmark_sharing, **json.loads(sharing_path.read_text())}
        )
        if sharing_path.exists()
        else SharingSettings.model_validate(cfg.benchmark_sharing)
    )
    recommendation_cache = {"expires": 0, "entries": []}
    store = Store(cfg.state_dir / "history.sqlite3")
    store.retention_days = cfg.retention_days
    store.account_check = account_checker or (
        lambda username: account_available(username, cfg.pam_service)
    )
    users = Users(store, cfg.user_policies)
    supplied_docker = docker
    catalog = catalog or Catalog()
    authenticate = authenticator or verify_password
    hardware = hardware_provider or snapshot
    runtimes = Runtimes(cfg, hardware) if supplied_docker is None else None
    docker = supplied_docker or runtimes.client("cpu", register=True)
    if runtimes:
        runtimes.observer = store.observe_container
    docker.observer = store.observe_container

    def runtime_status():
        """Read all isolated slots or the injected single-runtime test adapter."""
        return runtimes.status() if runtimes else docker.status()

    sessions = Sessions(cfg.session_seconds)
    jobs = Jobs(store, cfg.ollama_num_parallel)
    jobs.scheduler.capacity = scheduler_policy.queue_size
    jobs.scheduler.timeout = scheduler_policy.queue_timeout
    jobs.scheduler.queue_users = scheduler_policy.queue_users
    wake_sampler = None

    def benchmarking():
        return jobs.job["state"] == "running" and jobs.job.get("action") == "benchmark"

    def sample_once():
        """Persist one host/runtime observation while containing expected probe failures."""
        with jobs.lock:
            benchmark = benchmarking()
            if not benchmark:
                store.queue_peak(
                    [ticket.username for ticket in jobs.scheduler.tickets if not ticket.active]
                )
        timestamp = time.time()
        data = {"hardware": hardware()}
        if benchmark:
            # Avoid contending with the benchmark for Ollama or waiting on Docker stats.
            data["benchmark"] = True
        else:
            try:
                data["ollama"] = runtime_status()
            except Exception as exc:
                data["ollama"] = {"running": False, "error": diagnostic(exc)}
        store.sample(data, cfg.retention_days, timestamp=timestamp)

    async def sampler(wake):
        """Collect periodic observations until application shutdown requests cancellation."""
        while True:
            wake.clear()
            try:
                await run_in_threadpool(sample_once)
            except Exception:
                log.exception("Resource sampling failed")
            with jobs.lock:
                delay = min(cfg.sample_seconds, 1) if benchmarking() else cfg.sample_seconds
            with suppress(TimeoutError):
                await asyncio.wait_for(wake.wait(), delay)

    @asynccontextmanager
    async def lifespan(app):
        """Start optional telemetry and stop the sampler/executor during application shutdown."""
        nonlocal wake_sampler
        task = None
        if sampling:
            wake = asyncio.Event()
            loop = asyncio.get_running_loop()
            wake_sampler = partial(loop.call_soon_threadsafe, wake.set)
            task = asyncio.create_task(sampler(wake))
        yield
        wake_sampler = None
        if task:
            task.cancel()
            with suppress(asyncio.CancelledError):
                await task
        jobs.benchmark_stop.set()
        await run_in_threadpool(lambda: jobs.pool.shutdown(wait=True))
        await run_in_threadpool(close_relays)

    app = FastAPI(
        title="Llameros", lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None
    )
    app.state.store, app.state.jobs = store, jobs
    app.state.users = users
    app.add_middleware(BodyLimits, inference_bytes=cfg.inference_body_bytes)

    @app.middleware("http")
    async def security(request: Request, call_next):
        """Require HTTPS and same-origin CSRF protection for dashboard writes, then add security headers."""
        if request.url.scheme != "https":
            return JSONResponse({"detail": "HTTPS is required"}, status_code=400)
        gateway = request.url.path == PREFIX or request.url.path.startswith(PREFIX + "/")
        if request.method not in {"GET", "HEAD", "OPTIONS"} and not gateway:
            origin = request.headers.get("origin")
            if (
                not origin
                or urlsplit(origin).netloc != request.headers.get("host")
                or urlsplit(origin).scheme != "https"
            ):
                return JSONResponse(
                    {"detail": "Same-origin HTTPS requests are required"}, status_code=403
                )
            try:
                if int(request.headers.get("content-length", "0")) > 131072:
                    return JSONResponse({"detail": "Request too large"}, status_code=413)
            except ValueError:
                return JSONResponse({"detail": "Invalid content length"}, status_code=400)
            if request.url.path.startswith("/api/") and request.url.path != "/api/login":
                session = sessions.get(request.cookies.get(COOKIE, ""))
                csrf = request.headers.get("x-csrf-token", "")
                if not session or not secrets.compare_digest(session["csrf"], csrf):
                    return JSONResponse(
                        {"detail": "Invalid session or CSRF token"}, status_code=403
                    )
        activity_started = time.monotonic()
        response = await call_next(request)
        if (
            gateway
            and response.status_code >= 400
            and not getattr(request.state, "activity_recorded", False)
        ):
            # Early validation/auth/queue failures otherwise bypass gateway finalization.
            # Never record request bodies or bearer credentials.
            app.state.api_keys.record(
                getattr(request.state, "activity_key", ""),
                "",
                "",
                f"HTTP {response.status_code}",
                {},
                time.monotonic() - activity_started,
            )
        response.headers.update(
            {
                "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
                "X-Content-Type-Options": "nosniff",
                "X-Frame-Options": "DENY",
                "Referrer-Policy": "no-referrer",
                "Cache-Control": "no-store",
                "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
            }
        )
        return response

    @app.exception_handler(RequestValidationError)
    async def request_validation_error(request, exc):
        if request.url.path.startswith("/api/benchmark-sharing"):
            # Pydantic input errors can otherwise echo submitted private values.
            return JSONResponse({"detail": "Invalid benchmark sharing request"}, status_code=422)
        return await request_validation_exception_handler(request, exc)

    @app.exception_handler(DockerError)
    async def docker_error(request, exc):
        """Map managed-runtime failures to a dashboard service-unavailable response."""
        return JSONResponse({"detail": diagnostic(exc)}, status_code=503)

    @app.exception_handler(httpx.HTTPError)
    async def upstream_error(request, exc):
        """Translate catalogue/Ollama HTTP failures to a bad-gateway response."""
        return JSONResponse({"detail": diagnostic(exc)}, status_code=502)

    @app.exception_handler(ValueError)
    async def value_error(request, exc):
        """Expose validation failures as dashboard HTTP 400 responses."""
        return JSONResponse({"detail": diagnostic(exc)}, status_code=400)

    def require_session(request: Request):
        """Resolve the cookie and current account policy; reject expired or blocked sessions."""
        session = sessions.get(request.cookies.get(COOKIE, ""))
        account = users.get(session["username"]) if session else None
        if not session or not users.active(session["username"]):
            if session:
                sessions.remove(request.cookies.get(COOKIE, ""))
            raise HTTPException(401, "Sign in with an allowed Linux account")
        return {**session, "role": account["role"]}

    def require_admin(session=Depends(require_session)):
        """Require a current admin role independently of client-side board visibility."""
        if session["role"] != "admin":
            raise HTTPException(403, "Administrator access required")
        return session

    protected = [Depends(require_admin)]
    signed_in = [Depends(require_session)]

    @app.post("/api/login")
    def login(body: Login, request: Request, response: Response):
        """Rate-limit PAM login, remember account policy, and issue a secure session cookie and CSRF token."""
        source = request.client.host if request.client else "unknown"
        if not sessions.allow_attempt(source, body.username) or not sessions.pam_slots.acquire(
            blocking=False
        ):
            store.security_event(body.username, "login", source, "throttled")
            raise HTTPException(
                429, "Too many login attempts; retry later", headers={"Retry-After": "60"}
            )
        try:
            valid = (
                not users.get(body.username)["blocked"]
                and store.account_check(body.username)
                and authenticate(body.username, body.password, cfg.pam_service)
            )
        finally:
            sessions.pam_slots.release()
        if not valid:
            store.security_event(body.username, "login", source, "denied")
            raise HTTPException(401, "Linux authentication failed")
        sessions.remove(request.cookies.get(COOKIE, ""))
        users.remember(body.username)
        token, session = sessions.create(body.username)
        store.security_event(body.username, "login", source)
        response.set_cookie(
            COOKIE,
            token,
            secure=True,
            httponly=True,
            samesite="strict",
            max_age=cfg.session_seconds,
            path="/",
        )
        return {
            "username": body.username,
            "csrf": session["csrf"],
            "role": users.get(body.username)["role"],
            "certificate_download_enabled": cfg.certificate_download_enabled,
        }

    @app.get("/api/session")
    def session_info(session=Depends(require_session)):
        """Return the signed-in identity, current role, and session CSRF token."""
        return {
            "username": session["username"],
            "csrf": session["csrf"],
            "role": session["role"],
            "certificate_download_enabled": cfg.certificate_download_enabled,
        }

    @app.get("/api/certificate", dependencies=signed_in)
    def download_certificate():
        """Offer the public certificate chain to signed-in users when explicitly enabled."""
        if not cfg.certificate_download_enabled:
            raise HTTPException(404, "Certificate download disabled")
        try:
            content = public_certificate(cfg)
        except (OSError, ValueError):
            raise HTTPException(503, "Public certificate unavailable") from None
        return Response(
            content,
            media_type="application/x-pem-file",
            headers={
                "Content-Disposition": 'attachment; filename="llameros-cert.pem"',
                "Cache-Control": "no-store",
                "X-Content-Type-Options": "nosniff",
            },
        )

    @app.post("/api/logout", dependencies=signed_in)
    def logout(request: Request, response: Response, session=Depends(require_session)):
        """Invalidate the server session and remove its secure browser cookie."""
        sessions.remove(request.cookies.get(COOKIE, ""))
        store.security_event(session["username"], "logout")
        response.delete_cookie(COOKIE, path="/", secure=True, httponly=True, samesite="strict")
        return {"ok": True}

    @app.get("/api/users", dependencies=protected)
    def list_users():
        """Expose discovered and remembered account policy to administrators only."""
        return {
            "users": [
                {**user, "limits": app.state.api_keys.limits.snapshot("user", user["username"])}
                for user in users.list()
            ]
        }

    @app.get("/api/security-events", dependencies=protected)
    def security_events():
        return {"events": store.security_history()}

    @app.post("/api/users/{username}", dependencies=protected)
    def update_user(username: str, body: UserUpdate, session=Depends(require_admin)):
        """Apply an admin role/block change and invalidate all sessions for a blocked account."""
        result = users.update(username, body, session["username"])
        if body.blocked:
            sessions.remove_user(username)
        return result

    @app.get("/api/user/dashboard", dependencies=signed_in)
    def user_dashboard(session=Depends(require_session)):
        """Return running-model allowlisted fields, overall model totals, and owner-only key usage.

        Include host utilization samples but omit activity logs, direct runtime URLs, and other users'
        key metadata.
        """
        try:
            runtime = runtime_status()
        except (DockerError, httpx.HTTPError):
            runtime = {"running": False, "loaded": []}
        # Never expose direct unauthenticated runtime URLs or administrative data.
        models = (
            [
                {
                    field: model[field]
                    for field in ("name", "model", "target", "hardware")
                    if field in model
                }
                for model in runtime.get("loaded", [])
            ]
            if runtime.get("running")
            else []
        )
        history = store.history()
        own_keys = app.state.api_keys.list(session["username"])
        return {
            "models": models,
            "keys": own_keys,
            "context_length": cfg.context_length,
            "history": {
                "benchmarks": history["benchmarks"],
                "models": app.state.api_keys.limits.models(history["models"], session["username"]),
                "samples": [
                    {
                        "timestamp": sample["timestamp"],
                        **({"benchmark": True} if sample.get("benchmark") else {}),
                        "hardware": {
                            "gpus": [
                                {
                                    "id": hashlib.sha256(
                                        str(gpu.get("id", index)).encode()
                                    ).hexdigest()[:16],
                                    "utilization": gpu.get("utilization"),
                                }
                                for index, gpu in enumerate(
                                    sample.get("hardware", {}).get("gpus", [])
                                )
                            ],
                            **{
                                field: sample.get("hardware", {}).get(field, 0)
                                for field in ("cpu_percent", "memory_percent")
                            },
                        },
                    }
                    for sample in history["samples"]
                ],
            },
        }

    @app.get("/api/status", dependencies=protected)
    def status():
        """Return a dashboard status snapshot without exposing mutable internal job state."""
        try:
            runtime = runtime_status()
        except (DockerError, httpx.HTTPError) as exc:
            runtime = {"running": False, "error": diagnostic(exc)}
        return {
            "hardware": hardware(),
            "ollama": runtime,
            "job": jobs.status(),
            "user": current_user(),
            "gpu_mode": cfg.gpu,
            "context_length": cfg.context_length,
            "access": {"base_url": "/inference", "openai_url": "/inference/v1"},
        }

    @app.get("/api/catalog", dependencies=protected)
    def list_catalog(q: str = ""):
        """List public model families for the admin catalogue, bounding the search query."""
        return {"models": catalog.list(q[:100])}

    @app.get("/api/catalog/{family}/tags", dependencies=protected)
    def tags(family: str):
        """List selectable official tags for the requested model family."""
        return {"tags": catalog.tags(family)}

    @app.get("/api/model-info", dependencies=protected)
    def model_info(model: str):
        """Return sanitized readable catalogue information for a validated model name."""
        return catalog.description(validate_model(model))

    @app.get("/api/catalog/{family}/compatibility", dependencies=protected)
    def compatibility(family: str, cpu_only: bool = False):
        """Return family variants and an aggregate advisory fit for the selected CPU/GPU policy."""
        variants = catalog.variants(
            family,
            hardware(),
            "cpu" if cpu_only else cfg.gpu,
            cfg.ollama_num_parallel,
            cfg.context_length,
        )
        if cpu_only:
            for variant in variants:
                variant["fits"] = variant["cpu_fits"]
        return {
            "family": family,
            "cpu_only": cpu_only,
            "variants": variants,
            "fits": True
            if any(item["fits"] is True for item in variants)
            else None
            if any(item["fits"] is None for item in variants) or not variants
            else False,
        }

    @app.get("/api/fit", dependencies=protected)
    def fit(model: str, cpu_only: bool = False):
        """Estimate current memory fit from a model manifest and host hardware sample."""
        size = catalog.size(validate_model(model))
        return {
            "model": model,
            "download_bytes": size,
            **assess_fit(
                size,
                hardware(),
                "cpu" if cpu_only else cfg.gpu,
                cfg.ollama_num_parallel,
                cfg.context_length,
            ),
        }

    @app.get("/api/activity", dependencies=protected)
    def activity(timeframe: Literal["24h", "week", "month", "all"] = "all"):
        return store.activity({"24h": 1, "week": 7, "month": 30, "all": 0}[timeframe])

    @app.get("/api/token-history", dependencies=signed_in)
    def token_history(session=Depends(require_session)):
        return store.token_history(None if session["role"] == "admin" else session["username"])

    @app.get("/api/user/token-history", dependencies=signed_in)
    def personal_token_history(session=Depends(require_session)):
        """Own hourly usage plus anonymous global totals, including for admin personal boards."""
        return store.token_history(session["username"], include_totals=True)

    @app.post("/api/activity/acknowledge", dependencies=protected)
    def acknowledge_activity(body: ActivityAcknowledgement):
        store.acknowledge_activity(body.failures)
        return {"acknowledged": True}

    @app.get("/api/history", dependencies=protected)
    def history(session=Depends(require_admin)):
        """Return full admin telemetry history and overall model-generation aggregates."""
        data = store.history()
        data["models"] = app.state.api_keys.limits.models(data["models"], session["username"])
        return data

    @app.post("/api/action-errors", dependencies=protected)
    def action_error(body: ActionError):
        """Persist bounded dashboard failure metadata without prompt or credential content."""
        store.event("dashboard-action:failed", "dashboard", "Client action failed")
        return {"ok": True}

    @app.get("/api/storage", dependencies=protected)
    def storage_info():
        """Describe the active model storage location for the admin configuration panel."""
        return docker.storage_info()

    @app.get("/api/scheduler", dependencies=protected)
    def scheduler_info():
        with jobs.lock:
            return scheduler_policy.model_dump()

    @app.post("/api/scheduler", dependencies=protected)
    def configure_scheduler(body: SchedulerSettings):
        nonlocal cfg, scheduler_policy
        with jobs.lock:
            runtime_changed = (
                body.ollama_num_parallel != cfg.ollama_num_parallel
                or body.max_loaded_models != cfg.max_loaded_models
            )
            if runtime_changed:
                if jobs.scheduler.conflicts() or jobs.job.get("state") == "running":
                    raise HTTPException(
                        409, "Wait for all inference and lifecycle operations to finish"
                    )
                if not body.confirmed:
                    raise HTTPException(400, "Confirm recreation of stopped Ollama containers")
                if runtime_status()["running"]:
                    raise HTTPException(
                        409, "Stop all Ollama runtimes before changing parallelism or model limits"
                    )
                # Existing, explicitly confirmed storage operation safely removes stopped owned
                # containers without deleting model files, ready for the new environment.
                if runtimes:
                    runtimes.configure_storage(runtimes.storage.directory, True)
                else:
                    docker.configure_storage(docker.storage_info()["directory"], True)
            write_json(scheduler_path, body.model_dump())
            cfg = replace(
                cfg,
                ollama_num_parallel=body.ollama_num_parallel,
                max_loaded_models=body.max_loaded_models,
            )
            if runtimes:
                runtimes.settings = cfg
            if hasattr(docker, "settings"):
                docker.settings = replace(
                    docker.settings,
                    ollama_num_parallel=body.ollama_num_parallel,
                    max_loaded_models=body.max_loaded_models,
                )
            scheduler_policy = body
            jobs.scheduler.capacity = body.queue_size
            jobs.scheduler.timeout = body.queue_timeout
            jobs.scheduler.parallel = body.ollama_num_parallel
            jobs.scheduler.queue_users = body.queue_users
        store.event("scheduler:completed", detail="Scheduler configuration updated")
        return body.model_dump()

    def stable_release():
        try:
            return releases.latest_version()
        except (httpx.HTTPError, ValueError):
            raise HTTPException(
                503, "Could not check the official Ollama release. Try again later."
            ) from None

    @app.get("/api/ollama/version", dependencies=protected)
    def ollama_version():
        latest = stable_release()
        running = None
        try:
            docker.ensure_running()
            value = docker.api("GET", "/api/version", timeout=3).get("version")
            if isinstance(value, str) and re.fullmatch(releases.VERSION, value):
                running = value
        except (DockerError, httpx.HTTPError, OSError, ValueError):
            pass  # A stopped or unreachable runtime can still be updated.
        baseline = configured_version or running
        return {
            "configured": configured_version,
            "running": running,
            "latest": latest,
            "update_available": releases.newer(latest, baseline) if baseline else None,
        }

    @app.post("/api/ollama/version", dependencies=protected)
    def update_ollama_version(body: releases.ReleaseSelection):
        nonlocal cfg, configured_version
        if not body.confirmed:
            raise HTTPException(400, "Confirm the Ollama image update")
        if body.version != stable_release():
            raise HTTPException(409, "The stable release changed. Check for updates again.")
        try:
            pins = releases.resolve_images(body.version)
        except (httpx.HTTPError, ValueError):
            raise HTTPException(
                503, "Could not verify both official image digests. Nothing was changed."
            ) from None
        with jobs.lock:
            if configured_version and not releases.newer(pins.version, configured_version):
                raise HTTPException(
                    409, "The configured runtime is already at this version or newer"
                )
            if jobs.scheduler.conflicts() or jobs.job.get("state") == "running":
                raise HTTPException(409, "Wait for inference and lifecycle operations to finish")
            if runtimes:
                for identity in list(runtimes.records):
                    client = runtimes.client(identity)
                    client.check_daemon()
                    data = client.inspect()
                    if data and data["State"]["Running"]:
                        raise HTTPException(409, "Stop all Ollama runtimes before updating")
            elif docker.status()["running"]:
                raise HTTPException(409, "Stop all Ollama runtimes before updating")
            updated = replace(cfg, **pins.images())
            write_json(release_path, pins.model_dump())
            cfg, configured_version = updated, pins.version
            if runtimes:
                runtimes.settings = cfg
            if hasattr(docker, "settings"):
                docker.settings = replace(docker.settings, **pins.images())
        store.event(
            "ollama-update:completed", detail=f"Selected Ollama {pins.version} for next start"
        )
        return {"version": pins.version}

    @app.get("/api/ollama", dependencies=protected)
    def ollama_info():
        with jobs.lock:
            return ollama_policy.model_dump()

    @app.post("/api/ollama", dependencies=protected)
    def configure_ollama(body: OllamaSettings):
        nonlocal cfg, ollama_policy
        with jobs.lock:
            if jobs.scheduler.conflicts() or jobs.job.get("state") == "running":
                raise HTTPException(
                    409, "Wait for all inference and lifecycle operations to finish"
                )
            if not body.confirmed:
                raise HTTPException(400, "Confirm recreation of stopped Ollama containers")
            # Inspect each runtime directly; aggregate status may mask errors.
            if runtimes:
                for identity in list(runtimes.records):
                    client = runtimes.client(identity)
                    client.check_daemon()
                    data = client.inspect()
                    if data and data["State"]["Running"]:
                        raise HTTPException(
                            409, "Stop all Ollama runtimes before saving Ollama settings"
                        )
                runtimes.configure_storage(runtimes.storage.directory, True)
            else:
                if docker.status()["running"]:
                    raise HTTPException(
                        409, "Stop all Ollama runtimes before saving Ollama settings"
                    )
                docker.configure_storage(docker.storage_info()["directory"], True)
            write_json(ollama_path, body.model_dump())
            cfg = replace(cfg, **body.model_dump())
            if runtimes:
                runtimes.settings = cfg
            if hasattr(docker, "settings"):
                docker.settings = replace(docker.settings, **body.model_dump())
            ollama_policy = body
        store.event(
            "ollama-config:completed",
            detail="Ollama environment settings updated; start Ollama to apply",
        )
        return body.model_dump()

    @app.post("/api/docker/restart", dependencies=protected, status_code=202)
    def restart_docker(body: DockerRestartRequest):
        if not body.confirmed:
            raise HTTPException(
                400, "Confirm that restarting Docker will interrupt running containers"
            )

        def work(progress):
            progress({"status": "Restarting the rootless Docker daemon"})
            docker.restart_daemon()

        return jobs.submit("docker-restart", "", work)

    @app.get("/api/benchmark-sharing", dependencies=protected)
    def sharing_info():
        with jobs.lock:
            return sharing_policy.model_dump()

    @app.post("/api/benchmark-sharing", dependencies=protected)
    def configure_sharing(body: SharingSettings):
        nonlocal sharing_policy
        with jobs.lock:
            write_json(sharing_path, body.model_dump())
            sharing_policy = body
            recommendation_cache.update(expires=0, entries=[])
        return body.model_dump()

    @app.post("/api/benchmark-sharing/certificate", dependencies=protected)
    def sharing_certificate(body: SharingSettings):
        try:
            return inspect_server_certificate(body)
        except (OSError, ValueError):
            raise HTTPException(
                502,
                "Cannot inspect server certificate. Check the address, port, certificate expiry and IP SAN.",
            ) from None

    def share_preview():
        entries = []
        for row in store.benchmarks():
            try:
                candidate = shareable(row)
                # A syntactically public name can still be a private alias. Verify its
                # manifest against the official catalogue before allowing disclosure.
                catalog.size(candidate.model)
                entries.append(candidate.model_dump())
            except (ValueError, KeyError, TypeError, httpx.HTTPError):
                continue
        return entries[:10]

    @app.get("/api/benchmark-sharing/preview", dependencies=protected)
    def preview_sharing():
        if not sharing_policy.enabled:
            raise HTTPException(409, "Enable the statistics server first")
        entries = share_preview()
        return {
            "destination": sharing_policy.url,
            "entries": entries,
            "note": "Up to 10 completed public-library results with six-case metrics. Anyone can submit. Results stay private and pending until server operator approval. Older or private models are excluded.",
        }

    @app.post("/api/benchmark-sharing/share", dependencies=protected)
    def share_benchmarks(body: ShareConfirmation):
        with jobs.lock:
            policy = sharing_policy
        if not policy.enabled:
            raise HTTPException(409, "Benchmark sharing is disabled")
        if not body.confirmed:
            raise HTTPException(400, "Confirm the exact public payload")
        if body.destination != policy.url:
            raise HTTPException(409, "Server changed; preview and confirm again")
        available = share_preview()
        if any(entry.model_dump() not in available for entry in body.entries):
            raise HTTPException(409, "Results changed; preview and confirm again")
        try:
            receipt = UploadReceipt.model_validate(
                exchange(
                    policy,
                    "POST",
                    "/api/v1/benchmarks",
                    {
                        "entries": [entry.model_dump() for entry in body.entries],
                    },
                )
            )
            return receipt.model_dump()
        except (ValueError, httpx.HTTPError, OSError) as exc:
            raise HTTPException(
                502,
                upload_failure(exc, has_placement=any(entry.placement for entry in body.entries)),
            ) from None

    @app.get("/api/benchmark-sharing/recommendations", dependencies=protected)
    def community_recommendations(cpu_only: bool = False):
        with jobs.lock:
            policy = sharing_policy
            entries = recommendation_cache["entries"]
            cached = recommendation_cache["expires"] > time.monotonic()
        if not policy.enabled:
            return {"models": [], "note": "Community benchmarks disabled"}
        if not cached:
            try:
                # Download the same public pages for every machine; match hardware locally.
                entries, offset = [], 0
                while offset < 100000:
                    data = exchange(
                        policy,
                        "GET",
                        f"/api/v1/benchmarks?limit=100&offset={offset}&include_placement=true",
                    )
                    page = data["entries"]
                    entries.extend(SharedBenchmark.model_validate(row) for row in page)
                    offset += len(page)
                    if not page or offset >= data["total"]:
                        break
                with jobs.lock:
                    if sharing_policy == policy:
                        recommendation_cache.update(entries=entries, expires=time.monotonic() + 600)
            except (ValueError, KeyError, TypeError, httpx.HTTPError):
                return {
                    "models": [],
                    "note": "Community server unavailable or untrusted; local suggestions remain available",
                }
        hw = hardware()
        profiles = [benchmark_profile(hw, "cpu")]
        if not cpu_only:
            targets = Runtimes.hardware_targets(hw)
            profiles.extend(
                benchmark_profile(hw, "single-gpu", [gpu])
                for gpu in targets.values()
                if gpu["supported"] and gpu["vendor"] != "cpu"
            )
            if runtimes:
                with runtimes.lock:
                    deployments = list(runtimes.deployments.values())
                for group in deployments:
                    if not group.get("ready") or not all(
                        device in targets for device in group["devices"]
                    ):
                        continue
                    devices = [targets[device] for device in group["devices"]]
                    try:
                        if group["placement"] == "sharded":
                            profiles.append(benchmark_profile(hw, "sharded", devices))
                        else:
                            profiles.extend(
                                benchmark_profile(hw, "replicated", [gpu]) for gpu in devices
                            )
                    except ValueError:
                        # Incomplete hardware discovery cannot establish an exact match.
                        continue
        return {
            "models": rank_matches(
                entries,
                profiles,
                cfg.context_length,
                cfg.ollama_num_parallel,
                cfg.ollama_flash_attention,
                cfg.ollama_kv_cache_type,
            ),
            "note": "Operator-approved community averages for matching hardware/settings/artifact. Approval is not proof. Throughput is not model quality. Sample counts are not independent users; ranges show disagreement.",
        }

    @app.post("/api/storage", dependencies=protected, status_code=202)
    def configure_storage(body: StorageRequest):
        """Queue confirmed storage reconfiguration under lifecycle scheduling protection."""

        def work(progress):
            """Execute the enclosing lifecycle operation in the worker and publish progress/results."""
            progress({"status": "Validating storage directory and reconfiguring stopped container"})
            return (
                runtimes.configure_storage(body.directory, body.confirmed)
                if runtimes
                else docker.configure_storage(body.directory, body.confirmed)
            )

        return jobs.submit(
            "storage-change",
            "",
            work,
        )

    @app.get("/api/models", dependencies=protected)
    def downloaded_models():
        """Prefer live inventory, falling back to disk/cache with explicit provenance and warnings."""
        try:
            runtime = docker.status()
            if runtime["running"]:
                return {
                    "models": runtime["models"],
                    "source": "live",
                    "cached_at": None,
                    "warnings": [],
                    "storage": docker.storage_info(),
                }
        except (DockerError, httpx.HTTPError) as exc:
            error = diagnostic(exc)
        else:
            error = ""
        try:
            inventory = docker.inventory()
        except (OSError, ValueError) as exc:
            inventory = {
                "models": [],
                "source": "unavailable",
                "cached_at": None,
                "warnings": [diagnostic(exc)],
            }
        if error:
            inventory["warnings"].append(error)
        return {**inventory, "storage": docker.storage_info()}

    @app.get("/api/job", dependencies=protected)
    def job():
        """Return the current lifecycle/inference progress snapshot for admin polling."""
        return jobs.status()

    @app.post("/api/container/{action}", dependencies=protected, status_code=202)
    def container(action: str):
        """Queue an allowed start/stop action after rejecting an already-matching runtime state."""
        if action not in {"start", "stop"}:
            raise HTTPException(404, "Unknown container action")

        def work(progress):
            """Execute the enclosing lifecycle operation in the worker and publish progress/results."""
            if action == "start" and runtimes:
                return runtimes.start(progress=progress)
            running = runtime_status()["running"]
            if running == (action == "start"):
                raise ValueError(
                    "Ollama is already running" if running else "Ollama is already stopped"
                )
            if action == "start":
                return docker.start(progress=progress)
            progress({"status": "Stopping Ollama container (up to 20 seconds grace period)"})
            return runtimes.stop() if runtimes else docker.stop()

        return jobs.submit(f"container-{action}", "", work)

    def installed(name: str) -> dict:
        """Resolve a downloaded model from the running inventory or raise a validation error."""
        validate_model(name)
        docker.ensure_running()
        models = docker.api("GET", "/api/tags").get("models", [])
        normalized = name if ":" in name else name + ":latest"
        for model in models:
            if model.get("name") == normalized or model.get("model") == normalized:
                return model
        raise ValueError("Download this model before loading or running it")

    def check_fit(size):
        """Refuse lifecycle admission when the conservative current-memory estimate does not fit."""
        if not assess_fit(size, hardware(), cfg.gpu, cfg.ollama_num_parallel, cfg.context_length)[
            "fits"
        ]:
            raise ValueError(
                "Insufficient currently available memory for the conservative fit estimate"
            )

    def is_loaded(name: str) -> bool:
        """Check whether a normalized model is resident in the single-runtime adapter."""
        normalized = name if ":" in name else name + ":latest"
        return any(
            model.get("name", model.get("model")) == normalized
            for model in docker.api("GET", "/api/ps").get("models", [])
        )

    @app.post("/api/models/{action}", dependencies=protected, status_code=202)
    def model_action(action: str, body: ModelActionRequest):
        """Queue validated pull/load/unload work with the appropriate device reservation."""
        name = validate_model(body.model)
        if action not in {"pull", "load", "unload", "delete"}:
            raise HTTPException(404, "Unknown model action")
        target_id = body.target
        devices = body.targets
        if devices:
            if not runtimes or action != "load" or target_id:
                raise HTTPException(400, "Use either target or targets when loading a model")
            if (
                len(set(devices)) != len(devices)
                or any(
                    not re.fullmatch(r"gpu-[a-f0-9]{16}", device) and device != "cpu"
                    for device in devices
                )
                or (len(devices) > 1 and "cpu" in devices)
            ):
                raise HTTPException(400, "Select either CPU alone or distinct GPU targets")
            if len(devices) == 1:
                target_id = devices[0]
            else:
                return jobs.submit(
                    action,
                    name,
                    lambda progress: runtimes.load_many(
                        name, devices, cfg.context_length, progress
                    ),
                    targets={*devices, runtimes.deployment_id(devices)},
                )
        if runtimes and action == "load" and not target_id:
            runtimes.refresh()
            target_id = next(
                (
                    target["id"]
                    for target in runtimes.targets.values()
                    if target["vendor"] != "cpu" and target["supported"]
                ),
                "cpu",
            )

        def work(progress):
            """Execute the enclosing lifecycle operation in the worker and publish progress/results."""
            if action == "delete":
                if runtimes:
                    return runtimes.delete(name, progress)
                normalized = name if ":" in name else name + ":latest"
                state = docker.status()
                if state.get("error"):
                    raise DockerError("Cannot verify model residency before deletion")
                if any(
                    model.get("name", model.get("model")) == normalized
                    for model in state.get("loaded", [])
                ):
                    raise ValueError("Stop the model before deleting it")
                if not state["running"]:
                    docker.start(progress=progress)
                progress({"status": "Deleting model from storage"})
                return docker.api("DELETE", "/api/delete", {"model": name})
            if action == "pull":
                step = "Checking model manifest"
                try:
                    progress({"status": step})
                    size = catalog.size(name)
                    step = "Checking available memory"
                    progress({"status": step})
                    check_fit(size)
                    step = "Downloading model with Ollama"
                    progress({"status": step})
                    docker.pull(name, progress)
                except Exception as exc:
                    raise ModelPullError(step, exc) from exc
                return {"message": "Model downloaded"}
            if runtimes and action == "unload":
                return runtimes.unload(name, body.target, progress)
            if runtimes and action == "load":
                # Start the selected runtime first. Its live inventory and all
                # model operations must use that container, never the CPU adapter.
                return runtimes.load(
                    name,
                    None,
                    target_id,
                    cfg.context_length,
                    progress,
                )
            info = installed(name)
            active = is_loaded(name)
            if active == (action == "load"):
                raise ValueError(
                    "Model is already loaded" if active else "Model is already unloaded"
                )
            if action == "load":
                if docker.api("GET", "/api/ps").get("models", []):
                    raise ValueError(
                        "Only one model may be loaded. Unload the running model first."
                    )
                check_fit(info["size"])
            progress(
                {
                    "status": "Loading model into memory"
                    if action == "load"
                    else "Unloading model from memory"
                }
            )
            return docker.api(
                "POST",
                "/api/generate",
                {
                    "model": name,
                    "stream": False,
                    "keep_alive": 0 if action == "unload" else keep_alive_value(cfg),
                    "options": {"num_ctx": cfg.context_length},
                },
            )

        reservations = {target_id} if target_id and action in {"load", "unload"} else None
        if runtimes and target_id and action == "unload":
            reservations = runtimes.reservation_targets(target_id)
        return jobs.submit(
            action,
            name,
            work,
            targets=reservations,
        )

    @app.post("/api/benchmark", dependencies=protected, status_code=202)
    def benchmark(body: ModelRequest):
        """Reserve all devices for manually stoppable speed and sustained-load tests."""
        name = validate_model(body.model)
        stress_options = {}
        if runtimes:
            client, deployment = runtimes.model_runtime(name, body.target)
            if deployment.get("placement") == "replicated":
                if len(deployment["workers"]) != deployment["worker_count"]:
                    raise HTTPException(
                        409,
                        f"Only {len(deployment['workers'])} of {deployment['worker_count']} replica workers are ready. Restore all replicas before benchmarking the pool.",
                    )
                workers = {
                    worker: client if worker == client.target["id"] else runtimes.client(worker)
                    for worker in deployment["workers"]
                }
                if any(node is None for node in workers.values()):
                    raise HTTPException(409, "A selected replica worker is no longer available")
                stress_options["replica_workers"] = workers
        else:
            if not is_loaded(name):
                raise HTTPException(409, "Load the model before benchmarking")
            client, deployment = docker, {}
        target = deployment["target"] if runtimes else body.target or "cpu"
        hw = hardware()
        snapshot = {}
        if runtimes:
            try:
                mode = deployment.get("placement", "cpu" if target == "cpu" else "single-gpu")
                if mode == "sharded":
                    targets = runtimes.hardware_targets(hw)
                    measured = [targets[device] for device in deployment["devices"]]
                else:
                    measured = [] if mode == "cpu" else [client.target]
                profile, placement = benchmark_profile(hw, mode, measured)
                snapshot = {
                    "share_hardware": profile.model_dump(),
                    "share_placement": placement.model_dump(),
                }
            except (KeyError, ValueError):
                # Still allow a local benchmark if its measured hardware cannot be described.
                pass
        else:
            snapshot = {"share_hardware": hardware_profile(hw).model_dump()}
        benchmark_environment = {
            "flash_attention": cfg.ollama_flash_attention,
            "kv_cache_type": cfg.ollama_kv_cache_type,
        }

        def save_result(result):
            result.update(snapshot)
            result["share_environment"] = benchmark_environment
            store.save_benchmark(result)

        def work(progress):
            result = asyncio.run(
                measure(
                    client,
                    name,
                    target,
                    cfg.context_length,
                    cfg.ollama_num_parallel,
                    progress,
                    jobs.benchmark_stop,
                    scheduler_policy.model_dump(),
                    save_result,
                    **stress_options,
                )
            )
            save_result(result)
            return result

        accepted = jobs.submit("benchmark", name, work)
        if notify := wake_sampler:
            notify()
        return accepted

    @app.post("/api/benchmark/stop", dependencies=protected)
    def stop_benchmark():
        with jobs.lock:
            if jobs.job.get("action") != "benchmark" or jobs.job.get("state") != "running":
                raise HTTPException(409, "No benchmark is running")
            jobs.benchmark_stop.set()
        return {"stopping": True}

    @app.post("/api/generate", dependencies=protected, status_code=202)
    def generate(body: GenerateRequest, session=Depends(require_admin)):
        """Queue bounded admin playground inference against an already-loaded model and record totals."""
        name = validate_model(body.model)
        quota_scopes = [
            ("user", session["username"]),
            app.state.api_keys.limits.model_scope(session["username"], name),
        ]
        app.state.api_keys.limits.check(quota_scopes)

        def work(progress):
            """Execute the enclosing lifecycle operation in the worker and publish progress/results."""
            if not runtimes:
                installed(name)
            client = runtimes.model_client(name, body.target) if runtimes else docker
            if not runtimes and not is_loaded(name):
                raise ValueError("Load the model before using the inference playground")
            progress(
                {
                    "status": "Generating response; duration and token counts will be available on completion"
                }
            )
            options = {"num_ctx": cfg.context_length, "num_predict": body.max_tokens}
            if runtimes and client.target["id"] == "cpu":
                options.update(num_gpu=0)
            started = app.state.api_keys.limits.check(quota_scopes)
            result = {}
            try:
                result = client.api(
                    "POST",
                    "/api/generate",
                    {
                        "model": name,
                        "prompt": body.prompt,
                        "stream": False,
                        "options": options,
                        "keep_alive": keep_alive_value(cfg),
                    },
                )
            finally:
                app.state.api_keys.limits.charge(
                    quota_scopes,
                    {
                        "prompt": result.get("prompt_eval_count"),
                        "output": result.get("eval_count"),
                    },
                    started,
                )
            store.generation(result)
            return {
                key: result.get(key)
                for key in (
                    "model",
                    "response",
                    "thinking",
                    "eval_count",
                    "eval_duration",
                    "total_duration",
                )
            }

        return jobs.submit("generate", name, work)

    install_gateway(
        app,
        cfg,
        store,
        jobs,
        signed_in,
        runtime_status,
        runtimes,
        docker,
        gateway_transport,
        require_session=require_session,
    )

    static = Path(__file__).parent / "static"
    app.mount("/static", StaticFiles(directory=static), name="static")

    @app.get("/")
    def index():
        """Serve the public sign-in/dashboard shell; API dependencies enforce actual access."""
        return FileResponse(static / "index.html")

    return app
