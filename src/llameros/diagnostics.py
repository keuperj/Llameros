"""Content-independent operational diagnostics safe for persistence and display."""

import re

import httpx


def _ollama_version_requirement(text):
    """Extract only numeric release versions, never free-form registry error text."""
    version = r"v?([0-9]{1,5}\.[0-9]{1,5}\.[0-9]{1,5})"
    match = re.search(
        rf"\bmodel requires ollama version {version} or newer \(current version is {version}\)",
        text,
    )
    if match:
        required, current = match.groups()
        return (
            f"This model requires Ollama {required} or newer; the runtime is {current}. "
            "Stop Ollama, update the configured runtime image digest, restart Llameros, "
            "then start Ollama and retry the download."
        )


class ModelPullError(RuntimeError):
    """Mark the local step that failed; never retain upstream text in the message."""

    def __init__(self, step, cause):
        from .docker import DockerError

        if isinstance(cause, httpx.HTTPStatusError):
            code = cause.response.status_code
            hint = {
                404: "Check that the model name and tag are available for download.",
                403: "Check access to the requested model.",
                429: "Too many requests. Wait before retrying.",
            }.get(code, "Check service availability before retrying.")
            reason = f"HTTP {code}. {hint}"
        elif isinstance(cause, httpx.TimeoutException):
            reason = "The request timed out. Check connectivity and retry."
        elif isinstance(cause, httpx.TransportError):
            reason = "Connection failed. Check service availability and connectivity."
        elif isinstance(cause, (DockerError, ValueError)):
            text = str(cause).lower()
            reasons = (
                ("not running", "Start the Ollama runtime and retry."),
                ("no space left", "Free disk space on the model storage volume and retry."),
                ("file does not exist", "Check that the requested model tag exists."),
                ("downloadable weights", "This manifest has no supported downloadable weights."),
                (
                    "insufficient currently available memory",
                    "Free memory or select a smaller variant.",
                ),
                (
                    "without a success response",
                    "Ollama ended the download without confirming success.",
                ),
            )
            reason = next((hint for marker, hint in reasons if marker in text), None)
            if reason is None:
                reason = _ollama_version_requirement(text) or diagnostic(cause)
        else:
            reason = "No more specific diagnostic is available."
        super().__init__(f"{step}: {reason}")


class RuntimeStartupSummary(RuntimeError):
    """Carry only diagnostics already sanitized by diagnostic()."""

    def __init__(self, diagnostics):
        self.diagnostics = diagnostics
        super().__init__("One or more runtimes are unavailable")


class RuntimeStartupError(RuntimeError):
    """Identify a failed runtime without exposing Docker output or upstream content."""

    def __init__(self, target_id, cause):
        self.target_id = target_id
        self.cause = cause
        super().__init__("Runtime container startup failed")


class GPUPlacementError(ValueError):
    """An actionable placement failure with a fixed, locally authored message."""


def diagnostic(exc: Exception) -> str:
    """Never include upstream text, URLs, paths, prompts, or credentials."""
    if isinstance(exc, ModelPullError):
        return str(exc)
    if isinstance(exc, RuntimeStartupSummary):
        return " ".join(exc.diagnostics)
    if isinstance(exc, GPUPlacementError):
        return str(exc)
    if isinstance(exc, RuntimeStartupError):
        # IDs originate from the fixed CPU identity or a SHA-256 GPU identity.
        target = "CPU" if exc.target_id == "cpu" else "GPU"
        return f"{target} container startup failed. {diagnostic(exc.cause)}"
    # Classify only Docker errors, never arbitrary model/HTTP exception content.
    # Output is entirely fixed text; do not echo the matched error or its arguments.
    from .docker import DockerError

    if isinstance(exc, DockerError):
        text = str(exc).lower()
        reasons = (
            (
                ("docker restart requires the standard rootless user socket",),
                "docker-restart-unsupported",
                "The dashboard can only restart standard rootless Docker (the local docker.service user service).",
            ),
            (
                ("docker user-service restart could not be confirmed",),
                "docker-restart",
                "Docker restart could not be confirmed. Check the docker.service user journal before retrying.",
            ),
            (
                ("ollama environment differs",),
                "container-environment",
                "Ollama environment settings changed. Stop all runtimes, save Ollama settings with container recreation confirmed, then Start Ollama. Model files are retained.",
            ),
            (
                ("runtime parallelism differs",),
                "container-parallelism",
                "Container parallelism differs from scheduler settings. Stop all runtimes and reapply model storage to recreate containers; model files are retained.",
            ),
            (
                ("bpf_prog_query(bpf_cgroup_device)",),
                "gpu-cgroup",
                "The NVIDIA legacy hook could not query cgroup device rules. For rootless Docker, check that the Engine supports NVIDIA CDI via --gpus and can resolve the GPU UUIDs. See the NVIDIA CDI troubleshooting guide.",
            ),
            (
                ("unresolvable cdi devices", "cdi device injection failed"),
                "gpu-cdi",
                "Docker could not inject the requested CDI devices. Check the NVIDIA CDI spec and the daemon's CDI search directories.",
            ),
            (
                (
                    "could not select device driver",
                    "nvidia-container",
                    "unknown or invalid runtime name",
                    "nvml",
                    "cuda driver",
                ),
                "gpu-runtime",
                "Docker could not initialize GPU access. Check the NVIDIA Container Toolkit, Docker GPU runtime and host driver.",
            ),
            (
                ("legacy or differently assigned container", "unsafe legacy runtime"),
                "container-isolation",
                "The existing container has incompatible isolation or hardware labels. Stop all runtimes and reapply model storage; model files are retained.",
            ),
            (
                ("runtime image differs", "older ollama container is running"),
                "container-image",
                "The existing container uses a different configured image. Stop it before retrying startup; the old container and model files are preserved.",
            ),
            (
                ("rootful docker refused",),
                "docker-policy",
                "Rootful Docker is disabled in configuration. Check the service Docker endpoint and allow_rootful_docker setting.",
            ),
            (
                ("permission denied",),
                "docker-permission",
                "Docker access was denied. Check Docker socket permissions for the Llameros service account.",
            ),
            (
                ("did not become ready",),
                "runtime-readiness",
                "The container started but Ollama did not become ready. Inspect that container's Docker logs.",
            ),
        )
        for patterns, code, message in reasons:
            if any(pattern in text for pattern in patterns):
                return f"Operation failed [runtime-error:{code}]; {message}"
    return "Operation failed [runtime-error]; check runtime availability and configuration"
