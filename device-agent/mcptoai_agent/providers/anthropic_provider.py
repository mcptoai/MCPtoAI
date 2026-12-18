"""Anthropic Messages API adapter'ı."""

from __future__ import annotations

from anthropic import AsyncAnthropic, DefaultAsyncHttpxClient

from ..net import resilient_http_client

from .base import AssistantTurn, Provider, ToolCall, ToolSpec
from .model_modalities import modalities_for_model
from .tool_schemas import provider_specs


class AnthropicProvider(Provider):
    name = "anthropic"

    def __init__(self, api_key: str, model: str) -> None:
        super().__init__(api_key, model)
        http_client = resilient_http_client(DefaultAsyncHttpxClient)
        # Kapı kancalı istemci kurulamadıysa SDK'nın kendi (kancasız) yeniden denemeleri kapatılır.
        self.client = AsyncAnthropic(api_key=api_key, http_client=http_client,
                                     **({} if http_client is not None else {"max_retries": 0}))

    async def list_models(self) -> list[dict]:
        """Discover models available to this Anthropic API key via /v1/models."""
        page = await self.client.models.list(limit=100)
        out = []
        while True:
            for m in page.data:
                out.append({
                    "id": m.id,
                    "name": getattr(m, "display_name", None),
                    "task": "chat",
                    "modalities": modalities_for_model(m.id, provider="anthropic"),
                })
            if not getattr(page, "has_more", False):
                break
            last_id = getattr(page, "last_id", None)
            if not last_id:
                break
            page = await self.client.models.list(limit=100, after_id=last_id)
        return out

    @staticmethod
    def _convert(messages: list[dict]) -> list[dict]:
        """Kanonik geçmişi Anthropic formatına çevirir.
        Ardışık tool mesajları tek bir user mesajında tool_result blokları olur."""
        out: list[dict] = []
        for m in messages:
            role = m["role"]
            if role == "user":
                images = m.get("images") or []
                if images or m.get("files"):
                    import re
                    content = [{"type": "text", "text": m["content"]}]
                    for image in images:
                        data_url = image.get("data_url", "")
                        match = re.fullmatch(r"data:(image/(?:jpeg|png|gif|webp));base64,([A-Za-z0-9+/]+={0,2})", data_url)
                        if not match:
                            raise ValueError("Unsupported Anthropic image format")
                        content.append({"type": "image", "source": {"type": "base64", "media_type": match.group(1), "data": match.group(2)}})
                    from mcptoai_core.documents import provider_file_blocks
                    content += provider_file_blocks(m.get("files", []), "anthropic")
                    out.append({"role": "user", "content": content})
                else:
                    out.append({"role": "user", "content": m["content"]})
            elif role == "assistant":
                blocks: list[dict] = []
                if m.get("content"):
                    blocks.append({"type": "text", "text": m["content"]})
                for tc in m.get("tool_calls", []):
                    blocks.append({"type": "tool_use", "id": tc.id, "name": tc.name, "input": tc.arguments})
                out.append({"role": "assistant", "content": blocks or [{"type": "text", "text": ""}]})
            elif role == "tool":
                block = {
                    "type": "tool_result",
                    "tool_use_id": m["tool_call_id"],
                    "content": m["content"],
                    "is_error": bool(m.get("is_error")),
                }
                if out and out[-1]["role"] == "user" and isinstance(out[-1]["content"], list):
                    out[-1]["content"].append(block)
                else:
                    out.append({"role": "user", "content": [block]})
        return out

    async def complete(self, system: str, messages: list[dict], tools: list[ToolSpec]) -> AssistantTurn:
        from ..provider_guard import ensure_provider_request_allowed
        ensure_provider_request_allowed()
        resp = await self.client.messages.create(
            model=self.model,
            max_tokens=16000,  # düşünen modeller bütçeyi düşünmeye harcayıp metinsiz bitebiliyordu
            system=system,
            messages=self._convert(messages),
            tools=[{"name": t.name, "description": t.description, "input_schema": t.input_schema} for t in provider_specs(tools, "anthropic")],
        )
        turn = AssistantTurn(stop_reason=str(getattr(resp, "stop_reason", "") or ""))
        for block in resp.content:
            if block.type == "text":
                turn.text += block.text
            elif block.type == "tool_use":
                turn.tool_calls.append(ToolCall(id=block.id, name=block.name, arguments=dict(block.input or {})))
        return turn
