"""Hermes in the Gru App. It calls Gru (custom/README.md), so no port is opened here."""

import asyncio
import hashlib
import json
import logging
import os
import uuid
from collections import OrderedDict
from pathlib import Path

import aiohttp

from gateway.config import Platform, PlatformConfig
from gateway.platforms._shared import extra_or_secret, get_scoped_secret
from gateway.platforms.base import BasePlatformAdapter, SendResult
from gateway.platforms.event import MessageEvent, MessageType
from hermes_constants import get_hermes_home

logger = logging.getLogger(__name__)

SERVER = (os.environ.get("GRU_URL") or "https://app.gru.ai").rstrip("/")
OWNER = "owner"
HEARTBEAT_S = 30
RETRY_MAX_S = 30
# Once Gru has refused the key, only its owner can change that.
REFUSED_S = 300
MAX_SEEN = 1000


class CodeRefused(Exception):
    pass


def _key_file() -> Path:
    return Path(get_hermes_home()) / "gru" / "key.json"


def _kept() -> dict | None:
    try:
        return json.loads(_key_file().read_text())
    except (OSError, ValueError):
        return None


class GruAdapter(BasePlatformAdapter):
    def __init__(self, config: PlatformConfig):
        # The key belongs to one owner, so whoever writes here is the owner: nobody else can be let in or kept out.
        config.extra = {**(config.extra or {}), "allow_from": [OWNER]}
        # Gru shows whether it is there.
        config.gateway_restart_notification = False
        super().__init__(config=config, platform=Platform("gru"))
        self._code = (extra_or_secret(config.extra, "code", "GRU_CODE") or "").strip()
        self._file = _key_file()
        self._ws = None
        self._task = None
        self._seen = OrderedDict()
        # Answers Gru has not confirmed. They go out again after a break, and Gru takes each once.
        self._answers = OrderedDict()

    async def connect(self, *, is_reconnect: bool = False) -> bool:
        self._task = asyncio.create_task(self._run())
        self._mark_connected()
        return True

    async def disconnect(self) -> None:
        self._mark_disconnected()
        if self._task:
            self._task.cancel()
            await asyncio.gather(self._task, return_exceptions=True)
            self._task = None

    async def _credentials(self, http: aiohttp.ClientSession) -> dict:
        """The address and key the code was traded for. A code works once, so they are kept in a file."""
        kept, code_id = _kept(), hashlib.sha256(self._code.encode()).hexdigest()
        if kept and kept.get("key") and (not self._code or kept.get("code") == code_id):
            return kept
        async with http.post(f"{SERVER}/api/app/external-agents/connect", json={"code": self._code}, timeout=aiohttp.ClientTimeout(total=30)) as answer:
            if answer.status == 401:
                raise CodeRefused
            answer.raise_for_status()
            body = await answer.json()
        fresh = {"code": code_id, "url": body["url"], "key": body["key"]}
        self._file.parent.mkdir(parents=True, exist_ok=True)
        new = self._file.with_suffix(".new")
        new.touch(mode=0o600)
        new.write_text(json.dumps(fresh))
        new.replace(self._file)
        return fresh

    async def _run(self) -> None:
        wait = 1
        async with aiohttp.ClientSession() as http:
            while True:
                pause = wait
                wait = min(wait * 2, RETRY_MAX_S)
                try:
                    known = await self._credentials(http)
                    async with http.ws_connect(known["url"], headers={"Authorization": f"Bearer {known['key']}"}, heartbeat=HEARTBEAT_S) as ws:
                        self._ws, wait, pause = ws, 1, 1
                        await ws.send_json({"type": "hello"})
                        for answer_id, text in list(self._answers.items()):
                            await ws.send_json({"type": "reply", "id": answer_id, "text": text})
                        async for raw in ws:
                            if raw.type == aiohttp.WSMsgType.TEXT:
                                await self._receive(json.loads(raw.data))
                except CodeRefused:
                    logger.error("[gru] Gru does not take this connection code. It works once and for a day: make a new one in the Gru App.")
                    return
                except aiohttp.WSServerHandshakeError as e:
                    if e.status == 401:
                        pause = REFUSED_S
                        logger.error("[gru] This agent was removed or connected elsewhere. Connect it again in the Gru App.")
                    else:
                        logger.warning("[gru] HTTP %s", e.status)
                except Exception as e:
                    logger.warning("[gru] connection: %s", e)
                finally:
                    self._ws = None
                await asyncio.sleep(pause)

    async def _receive(self, frame: dict) -> None:
        kind = frame.get("type")
        if kind == "reply-ack":
            self._answers.pop(frame["id"], None)
        elif kind == "error":
            logger.error("[gru] answer not taken: %s", frame.get("error"))
            self._answers.pop(frame.get("id"), None)
        if kind != "message":
            return
        delivery = frame["deliveryId"]
        if delivery not in self._seen:
            source = self.build_source(chat_id=OWNER, chat_name="Gru", chat_type="dm", user_id=OWNER, user_name=OWNER, message_id=str(delivery))
            await self.handle_message(MessageEvent(text=frame["text"], message_type=MessageType.TEXT, source=source, message_id=str(delivery), raw_message=frame))
            self._seen[delivery] = True
            while len(self._seen) > MAX_SEEN:
                self._seen.popitem(last=False)
        await self._frame({"type": "ack", "deliveryId": delivery})

    async def _frame(self, frame: dict) -> None:
        ws = self._ws
        if ws is None or ws.closed:
            return
        try:
            await ws.send_json(frame)
        except (ConnectionError, aiohttp.ClientError) as e:
            logger.warning("[gru] send: %s", e)

    async def send(self, chat_id, content, reply_to=None, metadata=None) -> SendResult:
        answer_id = uuid.uuid4().hex
        self._answers[answer_id] = content
        await self._frame({"type": "reply", "id": answer_id, "text": content})
        return SendResult(success=True, message_id=answer_id)

    async def send_typing(self, chat_id, metadata=None) -> None:
        await self._frame({"type": "typing"})

    async def get_chat_info(self, chat_id):
        return {"name": "Gru", "type": "dm"}


def _configured(config=None) -> bool:
    return bool(extra_or_secret(getattr(config, "extra", None) or {}, "code", "GRU_CODE") or _kept())


def _from_env() -> dict | None:
    code = get_scoped_secret("GRU_CODE", "")
    # There is one chat, so what Hermes sends by itself goes there, and it need not ask for a home channel.
    return {"code": code, "home_channel": {"chat_id": OWNER, "name": "Gru"}} if code else None


def register(ctx) -> None:
    ctx.register_platform(
        name="gru", label="Gru", adapter_factory=GruAdapter,
        check_fn=lambda: True, validate_config=_configured, is_connected=_configured,
        env_enablement_fn=_from_env, required_env=["GRU_CODE"],
        max_message_length=0, emoji="🦾",
        platform_hint="You are chatting with your owner in the Gru App. It shows Markdown.",
    )
