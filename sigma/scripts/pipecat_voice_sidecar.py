"""Optional on-demand Pipecat voice sidecar for Sigma (127.0.0.1 local only).

Bridges real-time microphone PCM -> Pipecat -> GeminiLiveLLMService -> speaker PCM,
while delegating EVERY PC/app/screen/file/multi-step command to Sigma's existing
Node.js engine via the `execute_sigma_task(goal)` tool.
"""

import asyncio
import ctypes
import ctypes.wintypes as wt
import json
import os
import re
import signal
import sys
import time
from typing import Any

import httpx
from loguru import logger

from pipecat.adapters.llm.schemas.function_schema import FunctionSchema
from pipecat.adapters.llm.schemas.tools_schema import ToolsSchema
from pipecat.audio.vad.silero import SileroVADAnalyzer
from pipecat.audio.vad.vad_analyzer import VADParams
from pipecat.frames.frames import (
    BotStartedSpeakingFrame,
    BotStoppedSpeakingFrame,
    CancelFrame,
    EndFrame,
    ErrorFrame,
    Frame,
    FunctionCallsStartedFrame,
    InputAudioRawFrame,
    InputTransportMessageFrame,
    InterruptionFrame,
    LLMFullResponseEndFrame,
    LLMRunFrame,
    OutputAudioRawFrame,
    OutputTransportMessageFrame,
    OutputTransportMessageUrgentFrame,
    StartFrame,
    TranscriptionFrame,
    TTSTextFrame,
    UserStartedSpeakingFrame,
    UserStoppedSpeakingFrame,
)
from pipecat.observers.base_observer import BaseObserver, FramePushed
from pipecat.pipeline.pipeline import Pipeline
from pipecat.pipeline.runner import PipelineRunner
from pipecat.pipeline.task import PipelineParams, PipelineTask
from pipecat.processors.aggregators.llm_context import LLMContext
from pipecat.processors.aggregators.llm_response_universal import (
    LLMContextAggregatorPair,
    LLMUserAggregatorParams,
)
from pipecat.serializers.base_serializer import FrameSerializer
from pipecat.services.google.gemini_live.llm import (
    ContextWindowCompressionParams,
    GeminiLiveLLMService,
    GeminiModalities,
    GeminiVADParams,
)
from pipecat.services.llm_service import FunctionCallParams
from pipecat.transports.websocket.server import (
    SingleClientWebsocketServerParams,
    SingleClientWebsocketServerTransport,
)

# Configure lightweight console logging (never log GEMINI_API_KEY)
logger.remove()
logger.add(sys.stderr, level=os.getenv("SIGMA_PIPECAT_LOG_LEVEL", "INFO"))

SIGMA_PORT = int(os.getenv("SIGMA_PORT", "4242"))
WS_HOST = "127.0.0.1"
WS_PORT = int(os.getenv("SIGMA_PIPECAT_WS_PORT", "18765"))
INTERNAL_TOKEN = os.getenv("SIGMA_INTERNAL_TOKEN", "")
GEMINI_API_KEY = os.getenv("GEMINI_API_KEY", "")
GEMINI_LIVE_MODEL = os.getenv("SIGMA_PIPECAT_MODEL", "models/gemini-live-1")
VOICE_NAME = os.getenv("SIGMA_PIPECAT_VOICE", "Charon")
INACTIVITY_TIMEOUT_SEC = max(15, min(600, int(os.getenv("SIGMA_INACTIVITY_SEC", "60"))))
USER_NAME = os.getenv("SIGMA_USER_NAME", "Siva")

STOP_PHRASE_RX = re.compile(
    r"^(?:hey\s+|ok(?:ay)?\s+|hi\s+)?(?:sigma\s+)?(?:stop(?:\s+listening)?|off(?:\s+pannu)?|pothum|podhum|mudinjiduchu|shut\s*up|bye)\s*(?:bro|machan)?[.!?]*$",
    re.IGNORECASE,
)


def emit_event(tag: str, payload: dict[str, Any]):
    """Emit structured single-line event to Node parent over stdout."""
    try:
        sys.stdout.write(f"{tag} {json.dumps(payload, ensure_ascii=False)}\n")
        sys.stdout.flush()
    except Exception:
        pass


class SigmaWsPcmSerializer(FrameSerializer):
    """Ultra-lightweight WebSocket wire serializer: raw Int16 PCM + JSON control frames."""

    def __init__(self):
        super().__init__(
            FrameSerializer.InputParams(
                ignore_rtvi_messages=True,
                audio_in_sample_rate=16000,
                audio_out_sample_rate=24000,
            )
        )

    async def serialize(self, frame: Frame) -> list[str | bytes]:
        if isinstance(frame, OutputAudioRawFrame):
            # Convert audio only if upstream differs from 24kHz Gemini output
            if frame.sample_rate != 24000:
                audio_bytes = await self._resample_audio_out(frame.audio, frame.sample_rate)
            else:
                audio_bytes = frame.audio
            return [bytes(audio_bytes)] if audio_bytes else []
        if isinstance(frame, InterruptionFrame):
            return [json.dumps({"type": "interrupt"})]
        if isinstance(frame, (OutputTransportMessageFrame, OutputTransportMessageUrgentFrame)):
            return [json.dumps(frame.message, ensure_ascii=False)]
        return []

    async def deserialize(self, data: str | bytes) -> list[Frame]:
        if isinstance(data, (bytes, bytearray)):
            if not data:
                return []
            return [InputAudioRawFrame(audio=bytes(data), sample_rate=16000, num_channels=1)]
        if isinstance(data, str):
            try:
                msg = json.loads(data)
            except Exception:
                return []
            if isinstance(msg, dict):
                return [InputTransportMessageFrame(message=msg)]
        return []


def build_system_instruction() -> str:
    return (
        f"You are SIGMA, {USER_NAME}'s concise, sharp voice assistant on Windows. "
        "You understand mixed Tamil, Tanglish, and English naturally. "
        "Reply in natural, short Tanglish/English (1-2 sentences max, friendly 'bro'/'machan' vibe matching the user's style). "
        "\n\nCRITICAL TOOL & HONESTY RULES:\n"
        "1. NEVER pretend or claim you opened, closed, typed, clicked, searched, read, or sent anything on the PC without calling execute_sigma_task first.\n"
        "2. For ANY computer action — opening or closing apps, opening websites/URLs, searching YouTube/Google, WhatsApp/Instagram/Telegram tasks, finding/sending files, multi-step tasks, settings, or stop/sleep — ALWAYS call execute_sigma_task(goal='<full user goal verbatim>')!\n"
        "3. Wait for execute_sigma_task to return the real result before reporting done.\n"
        "4. If execute_sigma_task fails or returns an error, report the exact failure reason honestly — never invent excuses or claim success.\n"
        "5. If execute_sigma_task returns pendingConfirmation/needsConfirmation (for send/delete/payment/password/OTP/captcha), ask the user cleanly for confirmation and only proceed if they confirm.\n"
        "6. Do NOT repeat filler phrases while waiting for a tool. Keep replies crisp and natural."
    )


class SigmaSidecarRuntime:
    def __init__(self, boot_ts: float):
        self.boot_ts = boot_ts
        self.http = httpx.AsyncClient(base_url=f"http://127.0.0.1:{SIGMA_PORT}", timeout=45.0)
        self.task: PipelineTask | None = None
        self.transport: SingleClientWebsocketServerTransport | None = None
        self.llm: GeminiLiveLLMService | None = None

        self.last_activity_ts = time.monotonic()
        self.speech_ended_ts: float | None = None
        self.awaiting_first_audio = False
        self.bot_speaking = False
        self.current_state = "idle"
        self.bot_reply_buf = ""
        self.last_tool_key = ""
        self.last_tool_ts = 0.0
        self.stop_requested = False
        self.client_connected = False

    def ram_mb(self) -> float:
        try:
            class PROCESS_MEMORY_COUNTERS(ctypes.Structure):
                _fields_ = [
                    ("cb", wt.DWORD),
                    ("PageFaultCount", wt.DWORD),
                    ("PeakWorkingSetSize", ctypes.c_size_t),
                    ("WorkingSetSize", ctypes.c_size_t),
                    ("QuotaPeakPagedPoolUsage", ctypes.c_size_t),
                    ("QuotaPagedPoolUsage", ctypes.c_size_t),
                    ("QuotaPeakNonPagedPoolUsage", ctypes.c_size_t),
                    ("QuotaNonPagedPoolUsage", ctypes.c_size_t),
                    ("PagefileUsage", ctypes.c_size_t),
                    ("PeakPagefileUsage", ctypes.c_size_t),
                ]
            k32 = ctypes.WinDLL("kernel32", use_last_error=True)
            k32.GetCurrentProcess.restype = wt.HANDLE
            fn = getattr(k32, "K32GetProcessMemoryInfo", None)
            if fn is None:
                psapi = ctypes.WinDLL("psapi", use_last_error=True)
                fn = psapi.GetProcessMemoryInfo
            fn.argtypes = [wt.HANDLE, ctypes.POINTER(PROCESS_MEMORY_COUNTERS), wt.DWORD]
            fn.restype = wt.BOOL
            pmc = PROCESS_MEMORY_COUNTERS()
            pmc.cb = ctypes.sizeof(pmc)
            if fn(k32.GetCurrentProcess(), ctypes.byref(pmc), pmc.cb):
                return round(pmc.WorkingSetSize / (1024 * 1024), 1)
        except Exception:
            pass
        return 0.0

    async def notify_ui(self, state: str, transcript: str = "", extra_ws: dict[str, Any] | None = None):
        self.current_state = state
        payload: dict[str, Any] = {"state": state}
        if transcript:
            payload["transcript"] = transcript[:220]
        elif state == "idle":
            payload["transcript"] = ""

        # Push over WebSocket to orb.js
        if self.task:
            ws_msg = {"type": "state", **payload, **(extra_ws or {})}
            try:
                await self.task.queue_frame(OutputTransportMessageUrgentFrame(message=ws_msg))
            except Exception:
                pass

        # Push directly to Node /api/orb/state so Dynamic Pill updates immediately even without extra hops
        try:
            await self.http.post("/api/orb/state", json={**payload, "lastEvent": f"pipecat_{state}"}, timeout=1.5)
        except Exception:
            pass

    async def send_ws_json(self, msg: dict[str, Any]):
        if self.task:
            try:
                await self.task.queue_frame(OutputTransportMessageUrgentFrame(message=msg))
            except Exception:
                pass

    async def trigger_fallback(self, reason: str):
        if self.stop_requested:
            return
        self.stop_requested = True
        clean_reason = str(reason or "Gemini Live unavailable").strip()[:220]
        logger.error(f"[SIGMA PIPECAT] fallback triggered: {clean_reason}")
        emit_event("FALLBACK", {"reason": clean_reason, "ramMb": self.ram_mb()})
        await self.notify_ui("error", clean_reason, extra_ws={"fallback": True, "error": clean_reason})
        await self.send_ws_json({"type": "fallback", "reason": clean_reason})
        await asyncio.sleep(0.25)
        await self.shutdown("fallback")

    async def shutdown(self, reason: str = "stopped"):
        self.stop_requested = True
        emit_event("STOPPING", {"reason": reason, "ramMb": self.ram_mb()})
        if self.task:
            try:
                await self.task.cancel()
            except Exception:
                pass
        try:
            await self.http.aclose()
        except Exception:
            pass

    async def handle_execute_tool(self, params: FunctionCallParams):
        t_start = time.perf_counter()
        raw_goal = str((params.arguments or {}).get("goal") or "").strip()
        if not raw_goal:
            await params.result_callback({"ok": False, "error": "Empty goal"})
            return

        # Prevent duplicate rapid calls for identical command within 2.5s
        norm_key = re.sub(r"\s+", " ", raw_goal.lower())
        now_m = time.monotonic()
        if norm_key == self.last_tool_key and (now_m - self.last_tool_ts) < 2.5:
            logger.info(f"[SIGMA PIPECAT] duplicate tool skipped goal={raw_goal!r}")
            await params.result_callback({"ok": True, "duplicateSkipped": True, "reply": "Already running that command."})
            return

        self.last_tool_key = norm_key
        self.last_tool_ts = now_m
        self.last_activity_ts = now_m

        cmd_to_tool_ms = (
            round((t_start - self.speech_ended_ts) * 1000)
            if self.speech_ended_ts
            else 0
        )
        emit_event("METRICS", {
            "event": "tool_start",
            "goal": raw_goal,
            "commandToToolStartMs": cmd_to_tool_ms,
            "ramMb": self.ram_mb(),
        })
        await self.notify_ui("thinking", f"பண்றேன்: {raw_goal}")

        try:
            resp = await self.http.post(
                "/api/pipecat/execute",
                headers={"x-sigma-internal-token": INTERNAL_TOKEN},
                json={"goal": raw_goal, "source": "pipecat"},
                timeout=42.0,
            )
            data = resp.json() if resp.content else {"ok": False, "error": f"HTTP {resp.status_code}"}
        except Exception as exc:
            err_msg = f"Sigma bridge error: {exc}"
            await self.notify_ui("error", err_msg)
            await params.result_callback({"ok": False, "verified": False, "error": err_msg})
            return

        tool_ms = round((time.perf_counter() - t_start) * 1000)
        logger.info(
            f"[SIGMA PIPECAT] tool done ({tool_ms}ms) cmdToTool={cmd_to_tool_ms}ms ok={data.get('verified')} action={data.get('action')}"
        )
        emit_event("METRICS", {
            "event": "tool_done",
            "goal": raw_goal,
            "toolDurationMs": tool_ms,
            "commandToToolStartMs": cmd_to_tool_ms,
            "ramMb": self.ram_mb(),
        })

        await params.result_callback(data)

        if data.get("stopSession"):
            # Let Gemini speak "Sari bro" or close cleanly right after
            asyncio.create_task(self._delayed_stop("voice_stop", 1.2))

    async def _delayed_stop(self, reason: str, delay_s: float):
        await asyncio.sleep(delay_s)
        await self.shutdown(reason)


class SigmaPipelineObserver(BaseObserver):
    def __init__(self, runtime: SigmaSidecarRuntime):
        super().__init__(observe_every_push=False)
        self.rt = runtime

    async def on_push_frame(self, data: FramePushed):
        frame = data.frame

        if isinstance(frame, ErrorFrame):
            err_txt = str(frame.error or "Gemini Live error")
            await self.rt.trigger_fallback(err_txt)
            return

        if isinstance(frame, UserStartedSpeakingFrame):
            self.rt.last_activity_ts = time.monotonic()
            self.rt.awaiting_first_audio = False
            self.rt.speech_ended_ts = None
            if self.rt.bot_speaking:
                self.rt.bot_speaking = False
                emit_event("METRICS", {"event": "barge_in", "ramMb": self.rt.ram_mb()})
                await self.rt.send_ws_json({"type": "interrupt"})
            await self.rt.notify_ui("listening", "கேக்குறேன் bro")
            return

        if isinstance(frame, UserStoppedSpeakingFrame):
            self.rt.last_activity_ts = time.monotonic()
            self.rt.speech_ended_ts = time.perf_counter()
            self.rt.awaiting_first_audio = True
            self.rt.bot_reply_buf = ""
            await self.rt.notify_ui("thinking", "யோசிக்கிறேன் bro...")
            return

        if isinstance(frame, TranscriptionFrame):
            txt = str(frame.text or "").strip()
            if txt:
                self.rt.last_activity_ts = time.monotonic()
                await self.rt.send_ws_json({"type": "transcript", "role": "user", "text": txt})
                await self.rt.notify_ui(
                    "thinking" if self.rt.awaiting_first_audio else "listening",
                    txt,
                )
                if STOP_PHRASE_RX.match(txt):
                    await self.rt.notify_ui("idle", "")
                    asyncio.create_task(self.rt._delayed_stop("voice_stop_phrase", 0.35))
            return

        if isinstance(frame, FunctionCallsStartedFrame):
            self.rt.last_activity_ts = time.monotonic()
            await self.rt.notify_ui("thinking", "Working bro...")
            return

        if isinstance(frame, TTSTextFrame):
            chunk = str(frame.text or "")
            if chunk:
                self.rt.bot_reply_buf = (self.rt.bot_reply_buf + " " + chunk).strip() if not self.rt.bot_reply_buf.endswith(" ") else (self.rt.bot_reply_buf + chunk).strip()
                clean_reply = self.rt.bot_reply_buf[-180:]
                await self.rt.send_ws_json({"type": "transcript", "role": "bot", "text": self.rt.bot_reply_buf})
                await self.rt.notify_ui("speaking", clean_reply)
            return

        if isinstance(frame, (BotStartedSpeakingFrame, OutputAudioRawFrame)):
            self.rt.last_activity_ts = time.monotonic()
            if not self.rt.bot_speaking:
                self.rt.bot_speaking = True
            if self.rt.awaiting_first_audio and self.rt.speech_ended_ts:
                self.rt.awaiting_first_audio = False
                first_audio_ms = round((time.perf_counter() - self.rt.speech_ended_ts) * 1000)
                emit_event("METRICS", {
                    "event": "first_audio",
                    "firstAudioMs": first_audio_ms,
                    "ramMb": self.rt.ram_mb(),
                })
                logger.info(f"[SIGMA PIPECAT] speech_end_to_first_audio={first_audio_ms}ms | ram={self.rt.ram_mb()}MB")
            if self.rt.current_state != "speaking":
                await self.rt.notify_ui("speaking", self.rt.bot_reply_buf[-180:] or "பேசுறேன் bro...")
            return

        if isinstance(frame, (BotStoppedSpeakingFrame, LLMFullResponseEndFrame)):
            self.rt.last_activity_ts = time.monotonic()
            self.rt.bot_speaking = False
            self.rt.awaiting_first_audio = False
            if not self.rt.stop_requested:
                await self.rt.notify_ui("listening", "கேக்குறேன் bro")
            return

        if isinstance(frame, InputTransportMessageFrame):
            msg = frame.message if isinstance(frame.message, dict) else {}
            mtype = str(msg.get("type") or "").lower()
            if mtype == "stop":
                await self.rt.shutdown("client_stop_msg")


async def run_sidecar():
    boot_ts = time.perf_counter()
    if not GEMINI_API_KEY:
        emit_event("FALLBACK", {"reason": "Gemini API key missing in Sigma Settings"})
        return

    rt = SigmaSidecarRuntime(boot_ts)
    serializer = SigmaWsPcmSerializer()

    transport = SingleClientWebsocketServerTransport(
        host=WS_HOST,
        port=WS_PORT,
        params=SingleClientWebsocketServerParams(
            audio_in_enabled=True,
            audio_out_enabled=True,
            audio_in_sample_rate=16000,
            audio_out_sample_rate=24000,
            audio_out_channels=1,
            audio_out_10ms_chunks=2,
            audio_out_skip_pacing=True,  # Browser WebAudio schedules smooth buffered PCM playback cleanly
            add_wav_header=False,
            allowed_origins=[],
            session_timeout=None,
            serializer=serializer,
        ),
    )
    rt.transport = transport

    execute_schema = FunctionSchema(
        name="execute_sigma_task",
        description=(
            "Execute ANY real task on the user's Windows laptop via Sigma's universal task engine: "
            "open or close apps (Chrome, WhatsApp, VS Code, etc.), open websites directly, "
            "search web/YouTube, send/reply WhatsApp/Instagram/Telegram messages, find & send files, "
            "read/interact with screen, or stop listening. Pass the full user goal verbatim."
        ),
        properties={
            "goal": {
                "type": "string",
                "description": "The full user request/goal verbatim in Tamil, Tanglish, or English.",
            }
        },
        required=["goal"],
    )
    tools = ToolsSchema(standard_tools=[execute_schema])

    llm = GeminiLiveLLMService(
        api_key=GEMINI_API_KEY,
        settings=GeminiLiveLLMService.Settings(
            model=GEMINI_LIVE_MODEL,
            voice=VOICE_NAME,
            modalities=GeminiModalities.AUDIO,
            language="en-IN",
            system_instruction=build_system_instruction(),
            context_window_compression=ContextWindowCompressionParams(enabled=True),
            vad=GeminiVADParams(silence_duration_ms=700, prefix_padding_ms=250),
        ),
        tools=tools,
        inference_on_context_initialization=False,
    )
    llm.register_function("execute_sigma_task", rt.handle_execute_tool)
    rt.llm = llm

    context = LLMContext(tools=tools)
    vad_analyzer = SileroVADAnalyzer(
        params=VADParams(confidence=0.65, start_secs=0.18, stop_secs=0.45, min_volume=0.40)
    )
    context_aggregator = LLMContextAggregatorPair(
        context,
        user_params=LLMUserAggregatorParams(vad_analyzer=vad_analyzer),
    )

    pipeline = Pipeline(
        [
            transport.input(),
            context_aggregator.user(),
            llm,
            transport.output(),
            context_aggregator.assistant(),
        ]
    )

    observer = SigmaPipelineObserver(rt)
    task = PipelineTask(
        pipeline,
        params=PipelineParams(
            audio_in_sample_rate=16000,
            audio_out_sample_rate=24000,
            allow_interruptions=True,
            enable_metrics=False,
            enable_usage_metrics=False,
        ),
        observers=[observer],
    )
    rt.task = task

    @transport.event_handler("on_websocket_ready")
    async def on_ws_ready(_transport):
        startup_ms = round((time.perf_counter() - boot_ts) * 1000)
        emit_event(
            "READY",
            {
                "host": WS_HOST,
                "port": WS_PORT,
                "pid": os.getpid(),
                "startupMs": startup_ms,
                "ramMb": rt.ram_mb(),
                "model": GEMINI_LIVE_MODEL,
            },
        )

    @transport.event_handler("on_client_connected")
    async def on_client_connected(_transport, _ws):
        rt.client_connected = True
        rt.last_activity_ts = time.monotonic()
        emit_event("CONNECTED", {"ramMb": rt.ram_mb()})
        await rt.notify_ui("listening", "கேக்குறேன் bro")
        await task.queue_frames([LLMRunFrame()])

    @transport.event_handler("on_client_disconnected")
    async def on_client_disconnected(_transport, _ws):
        rt.client_connected = False
        emit_event("DISCONNECTED", {"ramMb": rt.ram_mb()})
        await rt.shutdown("client_disconnected")

    async def inactivity_watchdog():
        try:
            while not rt.stop_requested:
                await asyncio.sleep(2.0)
                idle_s = time.monotonic() - rt.last_activity_ts
                if not rt.client_connected and idle_s >= 15.0:
                    await rt.shutdown("no_client_15s")
                    return
                if rt.client_connected and not rt.bot_speaking and idle_s >= INACTIVITY_TIMEOUT_SEC:
                    await rt.notify_ui("idle", "sleep போறேன் bro")
                    await asyncio.sleep(0.5)
                    await rt.shutdown(f"inactivity_{INACTIVITY_TIMEOUT_SEC}s")
                    return
        except asyncio.CancelledError:
            pass

    watchdog_task = asyncio.create_task(inactivity_watchdog())
    runner = PipelineRunner(handle_sigint=False)

    loop = asyncio.get_running_loop()
    for sig in (signal.SIGTERM, signal.SIGINT):
        try:
            loop.add_signal_handler(sig, lambda s=sig: asyncio.create_task(rt.shutdown(f"signal_{s.name}")))
        except NotImplementedError:
            pass

    try:
        await runner.run(task)
    except Exception as exc:
        await rt.trigger_fallback(f"Pipeline error: {exc}")
    finally:
        watchdog_task.cancel()
        await rt.http.aclose()


if __name__ == "__main__":
    asyncio.run(run_sidecar())
