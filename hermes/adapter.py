"""Hermes in the Gru App. It calls Gru (custom/README.md), so no port is opened here."""

import asyncio
import base64
import hashlib
import json
import logging
import mimetypes
import os
import re
import tempfile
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
MAX_BYTES = 200 * 1024 * 1024
# A body can take its time: somebody speaks, a door locks.
BODY_S = 120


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
                        await ws.send_json({"type": "hello", "files": True})
                        for answer in list(self._answers.values()):
                            await ws.send_json(answer)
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
            paths, types, lost = await self._files(frame)
            kind = MessageType.TEXT if not paths else MessageType.PHOTO if all(t.startswith("image/") for t in types) else MessageType.DOCUMENT
            text = "\n\n".join(part for part in [frame["text"], *lost] if part)
            await self.handle_message(MessageEvent(text=text, message_type=kind, source=source, message_id=str(delivery), raw_message=frame, media_urls=paths, media_types=types))
            self._seen[delivery] = True
            while len(self._seen) > MAX_SEEN:
                self._seen.popitem(last=False)
        await self._frame({"type": "ack", "deliveryId": delivery})

    async def _files(self, frame: dict) -> tuple[list, list, list]:
        """What the owner sent, saved beside the key: the paths, the types, and a note for each that did not come."""
        paths, types, lost = [], [], []
        for index, sent in enumerate(frame.get("attachments") or []):
            name = re.sub(r"[\x00-\x1f\x7f/\\]", "_", sent["filename"])[-120:]
            path = self._file.parent / "gru-files" / f"{frame['deliveryId']}-{index + 1}" / (name if name.strip(". ") else "file")
            for pause in (1, 2, 4, 8, 16, None):
                try:
                    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
                    async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=None, sock_read=60)) as http, http.get(sent["url"]) as answer:
                        answer.raise_for_status()
                        with path.open("wb") as file:
                            async for chunk in answer.content.iter_chunked(1 << 20):
                                file.write(chunk)
                    path.chmod(0o600)
                    paths.append(str(path))
                    types.append(sent["mimeType"])
                    break
                except Exception as e:
                    if pause is None:
                        logger.warning("[gru] file not taken: %s", type(e).__name__)
                        lost.append(f"[From Gru: your owner sent {name}, but it could not be downloaded. Ask them to send it again.]")
                    else:
                        await asyncio.sleep(pause)
        return paths, types, lost

    async def _frame(self, frame: dict) -> None:
        ws = self._ws
        if ws is None or ws.closed:
            return
        try:
            await ws.send_json(frame)
        except (ConnectionError, aiohttp.ClientError) as e:
            logger.warning("[gru] send: %s", e)

    async def send(self, chat_id, content, reply_to=None, metadata=None) -> SendResult:
        return await self._reply(content)

    async def _reply(self, text: str, attachments: list | None = None) -> SendResult:
        answer = {"type": "reply", "id": uuid.uuid4().hex, "text": text, **({"attachments": attachments} if attachments else {})}
        self._answers[answer["id"]] = answer
        await self._frame(answer)
        return SendResult(success=True, message_id=answer["id"])

    async def _send_file(self, path: str, caption: str | None, name: str | None = None) -> SendResult:
        known, name = _kept(), name or os.path.basename(path)
        try:
            if os.path.getsize(path) > MAX_BYTES:
                return SendResult(success=False, error="it is larger than 200 MB")
            with open(path, "rb") as file:
                form = aiohttp.FormData()
                form.add_field("file", file, filename=name, content_type=mimetypes.guess_type(name)[0] or "application/octet-stream")
                url = known["url"].replace("ws", "http", 1).replace("/ws/agent", "/api/app/agent/uploads")
                async with aiohttp.ClientSession() as http, http.post(url, headers={"Authorization": f"Bearer {known['key']}"}, data=form) as answer:
                    answer.raise_for_status()
                    upload = (await answer.json())["uploadId"]
        except (OSError, aiohttp.ClientError) as e:
            logger.warning("[gru] file not sent: %s", type(e).__name__)
            return SendResult(success=False, error="the file could not be sent", retryable=True)
        return await self._reply(caption or "", [{"uploadId": upload}])

    async def send_image_file(self, chat_id, image_path, caption=None, reply_to=None, metadata=None, **_) -> SendResult:
        return await self._send_file(image_path, caption)

    async def send_video(self, chat_id, video_path, caption=None, reply_to=None, metadata=None, **_) -> SendResult:
        return await self._send_file(video_path, caption)

    async def send_voice(self, chat_id, audio_path, caption=None, reply_to=None, metadata=None, **_) -> SendResult:
        return await self._send_file(audio_path, caption)

    async def send_document(self, chat_id, file_path, caption=None, file_name=None, reply_to=None, metadata=None, **_) -> SendResult:
        return await self._send_file(file_path, caption, file_name)

    async def send_typing(self, chat_id, metadata=None) -> None:
        await self._frame({"type": "typing"})

    async def get_chat_info(self, chat_id):
        return {"name": "Gru", "type": "dm"}


async def _bodies(method: str, params: dict) -> dict:
    """One call to the server of tools for its bodies (MCP)."""
    kept = _kept()
    if not kept:
        raise RuntimeError("Gru is not connected")
    async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=BODY_S)) as http:
        url = kept["url"].replace("ws", "http", 1).replace("/ws/agent", "/api/app/agent/mcp")
        async with http.post(url, headers={"Authorization": f"Bearer {kept['key']}"}, json={"jsonrpc": "2.0", "id": 1, "method": method, "params": params}) as answer:
            data = await answer.json()
            if "result" not in data:
                error = data.get("error")
                raise RuntimeError(error["message"] if isinstance(error, dict) else f"Gru answered {answer.status}")
            return data["result"]


async def _body_functions(args: dict, **_) -> str:
    try:
        tools = (await _bodies("tools/list", {}))["tools"]
    except Exception as e:
        return json.dumps({"error": str(e)})
    name = args.get("name")
    if name:
        return json.dumps(next((tool for tool in tools if tool["name"] == name), {"error": f"There is no {name}"}))
    return "\n".join(f"{tool['name']}: {tool['description'].split('. ')[0]}" for tool in tools)


async def _body_call(args: dict, **_) -> str:
    try:
        result = await _bodies("tools/call", {"name": args["name"], "arguments": args.get("arguments") or {}})
    except Exception as e:
        return json.dumps({"error": str(e)})
    parts = []
    for part in result["content"]:
        if part["type"] == "image":
            # A tool here answers in words.
            with tempfile.NamedTemporaryFile(prefix="gru-", suffix="." + part["mimeType"].split("/")[-1], delete=False) as file:
                file.write(base64.b64decode(part["data"]))
            parts.append(f"The picture is in {file.name}")
        elif part["type"] == "text":
            parts.append(part["text"])
    text = "\n".join(parts)
    return json.dumps({"error": text}) if result.get("isError") else text


BODY_TOOLS = [
    (_body_functions, {
        "name": "gru_body_functions",
        "description": "What you can do with the bodies your owner gave you in the Gru App: devices with a camera, microphone, speaker, screen, lock and so on. Without a name it lists the functions; with one it says how to call it.",
        "parameters": {"type": "object", "properties": {"name": {"type": "string"}}},
    }),
    (_body_call, {
        "name": "gru_body_call",
        "description": "Call one of the functions that gru_body_functions lists, for example list_bodies, look, say or show.",
        "parameters": {"type": "object", "properties": {"name": {"type": "string"}, "arguments": {"type": "object"}}, "required": ["name"]},
    }),
]


def _configured(config=None) -> bool:
    return bool(extra_or_secret(getattr(config, "extra", None) or {}, "code", "GRU_CODE") or _kept())


def _from_env() -> dict | None:
    code = get_scoped_secret("GRU_CODE", "")
    # There is one chat, so what Hermes sends by itself goes there, and it need not ask for a home channel.
    return {"code": code, "home_channel": {"chat_id": OWNER, "name": "Gru"}} if code else None


def register(ctx) -> None:
    for handler, schema in BODY_TOOLS:
        ctx.register_tool(name=schema["name"], toolset="gru", schema=schema, handler=handler, is_async=True, check_fn=lambda: _kept() is not None, emoji="🦾")
    ctx.register_platform(
        name="gru", label="Gru", adapter_factory=GruAdapter,
        check_fn=lambda: True, validate_config=_configured, is_connected=_configured,
        env_enablement_fn=_from_env, required_env=["GRU_CODE"],
        max_message_length=0, emoji="🦾",
        platform_hint="You are chatting with your owner in the Gru App. It shows Markdown. They cannot see the files of this computer. To send them one, write MEDIA:/absolute/path/to/file in your answer: in the chat it becomes the file itself, up to 200 MB.",
    )
