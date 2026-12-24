"""Model providers a workspace can register, and how each becomes an Agno model.

Each provider maps to one Agno model class. Providers with a fixed public API
use the SDK's own endpoint. Azure OpenAI and OpenAI-compatible servers take a
base URL from the admin; that URL must pass the same outbound allowlist as
tools (HTTPS, allowlisted host, no private addresses), so a workspace cannot
point the server at internal hosts.
"""

from __future__ import annotations

import importlib
import re
from dataclasses import dataclass
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator

ProviderKey = Literal[
    "openai",
    "anthropic",
    "gemini",
    "groq",
    "moonshot",
    "nvidia",
    "azure_openai",
    "together",
    "openrouter",
    "deepseek",
    "openai_compatible",
]


@dataclass(frozen=True)
class LLMProvider:
    key: str
    label: str
    module: str
    class_name: str
    model_hint: str
    # A base URL is required (Azure endpoint, self-hosted server).
    needs_base_url: bool = False
    # The key may be left out (some self-hosted servers have none).
    key_optional: bool = False
    # Tenant credential provider name used when the model has no key of its own.
    credential_provider: str | None = None
    base_url_hint: str = ""


PROVIDERS: dict[str, LLMProvider] = {
    item.key: item
    for item in (
        LLMProvider(
            "openai",
            "OpenAI",
            "agno.models.openai",
            "OpenAIChat",
            "gpt-4.1-mini",
            credential_provider="openai",
        ),
        LLMProvider(
            "anthropic",
            "Anthropic",
            "agno.models.anthropic",
            "Claude",
            "claude-sonnet-4-20250514",
            credential_provider="anthropic",
        ),
        LLMProvider(
            "gemini",
            "Google Gemini",
            "agno.models.google",
            "Gemini",
            "gemini-2.5-flash",
            credential_provider="gemini",
        ),
        LLMProvider(
            "groq",
            "Groq",
            "agno.models.groq",
            "Groq",
            "llama-3.3-70b-versatile",
            credential_provider="groq",
        ),
        LLMProvider(
            "moonshot",
            "Moonshot (Kimi)",
            "agno.models.moonshot",
            "MoonShot",
            "kimi-k2",
            credential_provider="moonshot",
        ),
        LLMProvider(
            "nvidia",
            "NVIDIA",
            "agno.models.nvidia",
            "Nvidia",
            "meta/llama-3.3-70b-instruct",
            credential_provider="nvidia",
        ),
        LLMProvider(
            "azure_openai",
            "Azure OpenAI",
            "agno.models.azure",
            "AzureOpenAI",
            "your deployment name",
            needs_base_url=True,
            base_url_hint="https://<resource>.openai.azure.com",
        ),
        LLMProvider(
            "together",
            "Together AI",
            "agno.models.together",
            "Together",
            "meta-llama/Llama-3.3-70B-Instruct-Turbo",
        ),
        LLMProvider(
            "openrouter",
            "OpenRouter",
            "agno.models.openrouter",
            "OpenRouter",
            "openai/gpt-4.1-mini",
        ),
        LLMProvider("deepseek", "DeepSeek", "agno.models.deepseek", "DeepSeek", "deepseek-chat"),
        LLMProvider(
            "openai_compatible",
            "OpenAI-compatible (vLLM, LiteLLM, Ollama…)",
            "agno.models.openai.like",
            "OpenAILike",
            "the server's model name",
            needs_base_url=True,
            key_optional=True,
            base_url_hint="https://llm.example.com/v1",
        ),
    )
}

MODEL_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:/@+\-]{0,254}$")
API_VERSION_RE = re.compile(r"^[0-9]{4}-[0-9]{2}-[0-9]{2}(-preview)?$")
DEFAULT_AZURE_API_VERSION = "2024-10-21"


class ExtraConfig(BaseModel):
    """Extra model arguments an admin may set. Anything else is refused.

    Temperature is set on each agent, so it is not accepted here; neither are
    keys, URLs or clients, which only Atlas sets.
    """

    model_config = ConfigDict(extra="forbid")

    top_p: float | None = Field(default=None, ge=0, le=1)
    max_tokens: int | None = Field(default=None, ge=1, le=1_000_000)
    frequency_penalty: float | None = Field(default=None, ge=-2, le=2)
    presence_penalty: float | None = Field(default=None, ge=-2, le=2)
    seed: int | None = None
    stop: list[str] | None = Field(default=None, max_length=4)
    reasoning_effort: Literal["minimal", "low", "medium", "high"] | None = None
    timeout: float | None = Field(default=None, ge=1, le=600)
    api_version: str | None = None  # Azure OpenAI only

    @field_validator("stop")
    @classmethod
    def short_stops(cls, value: list[str] | None) -> list[str] | None:
        if value and any(len(item) > 100 for item in value):
            raise ValueError("Each stop sequence can be at most 100 characters")
        return value

    @field_validator("api_version")
    @classmethod
    def api_version_format(cls, value: str | None) -> str | None:
        if value is not None and not API_VERSION_RE.fullmatch(value):
            raise ValueError("api_version looks like 2024-10-21 (optionally -preview)")
        return value


def parse_extra_config(raw: dict[str, Any] | None) -> dict[str, Any]:
    """Validate and drop empty values. Raises ValueError with a readable message."""
    if not raw:
        return {}
    if "temperature" in raw:
        raise ValueError("Set temperature on each agent, not on the model")
    return ExtraConfig.model_validate(raw).model_dump(exclude_none=True)


def check_model_name(value: str) -> str:
    cleaned = value.strip()
    if not MODEL_NAME_RE.fullmatch(cleaned):
        raise ValueError("Model name can use letters, numbers and . _ : / @ + - only")
    return cleaned


def model_class(provider: LLMProvider) -> Any:
    module = importlib.import_module(provider.module)
    return getattr(module, provider.class_name)


def build_model(
    provider_key: str,
    *,
    model_name: str,
    api_key: str | None,
    base_url: str | None,
    extra: dict[str, Any],
    temperature: float | None,
) -> Any:
    """Make the Agno model object. URLs must already be validated by the caller."""
    from app.agent_runtime.factory import _supported_kwargs

    provider = PROVIDERS.get(provider_key)
    if provider is None:
        raise ValueError(f"Model provider is not supported: {provider_key}")
    cls = model_class(provider)
    values: dict[str, Any] = {
        "id": model_name,
        **{k: v for k, v in extra.items() if k != "api_version"},
    }
    if temperature is not None:
        values["temperature"] = temperature
    if provider.key == "azure_openai":
        values.update(
            azure_endpoint=base_url,
            azure_deployment=model_name,
            api_version=extra.get("api_version") or DEFAULT_AZURE_API_VERSION,
            api_key=api_key,
        )
    elif provider.key == "openai_compatible":
        # The OpenAI SDK insists on some key; servers without auth ignore it.
        values.update(base_url=base_url, api_key=api_key or "not-needed")
    else:
        values["api_key"] = api_key
    if provider.needs_base_url:
        # The workspace's own server, checked when saved: the OpenAI SDK would follow a
        # redirect from it anywhere, an internal address included, with the key attached.
        import httpx

        values["http_client"] = httpx.AsyncClient(
            follow_redirects=False, timeout=httpx.Timeout(600.0, connect=10.0)
        )
    return cls(**_supported_kwargs(cls, values))


def provider_catalog() -> list[dict[str, Any]]:
    return [
        {
            "key": item.key,
            "label": item.label,
            "model_hint": item.model_hint,
            "needs_base_url": item.needs_base_url,
            "key_optional": item.key_optional,
            "base_url_hint": item.base_url_hint,
            "uses_workspace_credential": item.credential_provider is not None,
        }
        for item in PROVIDERS.values()
    ]
