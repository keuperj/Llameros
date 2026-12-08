"""Resolve stable Ollama releases to immutable official standard and ROCm images."""

import re

import httpx
from pydantic import BaseModel, ConfigDict, Field

VERSION = r"[0-9]{1,5}\.[0-9]{1,5}\.[0-9]{1,5}"
DIGEST = r"sha256:[a-f0-9]{64}"


class ReleaseSelection(BaseModel):
    model_config = ConfigDict(extra="forbid")
    version: str = Field(pattern=f"^{VERSION}$")
    confirmed: bool = Field(default=False, strict=True)


class ReleasePins(BaseModel):
    model_config = ConfigDict(extra="forbid")
    version: str = Field(pattern=f"^{VERSION}$")
    ollama_image: str = Field(pattern=f"^ollama/ollama@{DIGEST}$")
    ollama_rocm_image: str = Field(pattern=f"^ollama/ollama@{DIGEST}$")

    def images(self):
        return self.model_dump(exclude={"version"})


def newer(candidate, baseline):
    return tuple(map(int, candidate.split("."))) > tuple(map(int, baseline.split(".")))


def metadata(url):
    response = httpx.get(url, timeout=5, trust_env=False, follow_redirects=False)
    response.raise_for_status()
    data = response.json()
    if not isinstance(data, dict):
        raise ValueError("Invalid release metadata")
    return data


def latest_version():
    release = metadata("https://api.github.com/repos/ollama/ollama/releases/latest")
    tag = release.get("tag_name")
    if (
        release.get("draft") is not False
        or release.get("prerelease") is not False
        or not isinstance(tag, str)
        or not re.fullmatch("v" + VERSION, tag)
    ):
        raise ValueError("Invalid stable release")
    return tag[1:]


def resolve_images(version):
    if not re.fullmatch(VERSION, version):
        raise ValueError("Invalid release version")

    def pin(suffix):
        tag = version + suffix
        data = metadata(f"https://hub.docker.com/v2/repositories/ollama/ollama/tags/{tag}")
        if data.get("name") != tag or not re.fullmatch(DIGEST, str(data.get("digest"))):
            raise ValueError("Invalid image release")
        return "ollama/ollama@" + data["digest"]

    return ReleasePins(version=version, ollama_image=pin(""), ollama_rocm_image=pin("-rocm"))
