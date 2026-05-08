"use client";
import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
/**
 * ChatbotOverlay — the reusable Chatbot panel.
 *
 * v0.1 ships the TALK pillar:
 *   - Natural-language text input
 *   - Voice input (MediaRecorder + server-side transcription)
 *   - LLM-driven replies via the agent's /chatbot/talk endpoint
 *   - Optional auto-spoken response (TTS)
 *
 * v0.2 will add ACTION execution (navigate / trigger / data_query),
 *      PERCEPTION (image + file upload),
 *      and PROACTIVE (alerts pushed from server).
 *
 * The component is fully driven by the AgentConfig prop — no agent-specific
 * code lives here.
 */
import { useEffect, useRef, useState } from "react";
import { ask, askStreaming, transcribe, detectLanguage, pick } from "../engine";
export function ChatbotOverlay({ config, speakReplies = true, onAction, commands, className }) {
    const [open, setOpen] = useState(true);
    const [minimized, setMinimized] = useState(false);
    const [state, setState] = useState("idle");
    const [turns, setTurns] = useState([]);
    const [textInput, setTextInput] = useState("");
    const [language, setLanguage] = useState("auto");
    const [error, setError] = useState(null);
    const [hasGreeted, setHasGreeted] = useState(false);
    const greetingKey = `chatbot-${config.agentId}-greeted`;
    const [attachments, setAttachments] = useState([]);
    const [isDragging, setIsDragging] = useState(false);
    const fileInputRef = useRef(null);
    const [showCamera, setShowCamera] = useState(false);
    const cameraVideoRef = useRef(null);
    const cameraStreamRef = useRef(null);
    function addAttachment(file, name, contentType) {
        const att = {
            id: Math.random().toString(36).slice(2),
            file: file instanceof File ? file : undefined,
            blob: !(file instanceof File) ? file : undefined,
            name,
            contentType,
            sizeBytes: file.size,
        };
        if (contentType.startsWith("image/")) {
            const reader = new FileReader();
            reader.onload = () => {
                att.preview = reader.result;
                setAttachments(prev => prev.map(a => a.id === att.id ? att : a));
            };
            reader.readAsDataURL(file);
        }
        setAttachments(prev => [...prev, att]);
    }
    function removeAttachment(id) {
        setAttachments(prev => prev.filter(a => a.id !== id));
    }
    // Theme
    const theme = config.theme || {};
    const primary = theme.primaryColor || "#3B82F6";
    const accent = theme.accentColor || "#10B981";
    const radiusPx = theme.radius === "sharp" ? 4 : theme.radius === "md" ? 10 : theme.radius === "xl" ? 24 : 16;
    const panelW = theme.panelWidth ?? 480;
    const panelH = theme.panelHeight ?? 640;
    const positionClass = theme.position === "bottom-left" ? "bottom-6 left-6" :
        theme.position === "top-right" ? "top-6 right-6" :
            theme.position === "top-left" ? "top-6 left-6" :
                "bottom-6 right-6";
    // Restore preferences
    useEffect(() => {
        if (typeof window === "undefined")
            return;
        if (localStorage.getItem(greetingKey) === "1")
            setHasGreeted(true);
    }, [greetingKey]);
    // === PROACTIVE pillar — WebSocket listener for server-pushed notifications
    // The orchestrator pipes any event_bus.publish("chatbot.proactive", ...) to
    // every connected client. We render + speak them as unprompted assistant turns.
    useEffect(() => {
        if (typeof window === "undefined" || !window.WebSocket)
            return;
        let ws = null;
        let reconnectTimer = null;
        let stopped = false;
        function connect() {
            if (stopped)
                return;
            try {
                const wsUrl = config.apiBase.replace(/^http/, "ws").replace(/\/$/, "") + "/ws";
                ws = new WebSocket(wsUrl);
                ws.onopen = () => console.log("[Chatbot] proactive WS connected");
                ws.onmessage = (e) => {
                    try {
                        const msg = JSON.parse(e.data);
                        if (msg?.channel !== "chatbot.proactive")
                            return;
                        // Filter by agent if the push targeted a specific one
                        if (msg.agentId && msg.agentId !== config.agentId)
                            return;
                        handleProactive(msg);
                    }
                    catch { }
                };
                ws.onclose = () => {
                    if (!stopped)
                        reconnectTimer = window.setTimeout(connect, 3000);
                };
                ws.onerror = () => { try {
                    ws?.close();
                }
                catch { } };
            }
            catch (e) {
                console.warn("[Chatbot] WS connect failed:", e);
                if (!stopped)
                    reconnectTimer = window.setTimeout(connect, 3000);
            }
        }
        connect();
        return () => {
            stopped = true;
            if (reconnectTimer)
                window.clearTimeout(reconnectTimer);
            try {
                ws?.close();
            }
            catch { }
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [config.apiBase, config.agentId]);
    // Render a proactive notification as an assistant turn + optionally speak
    function handleProactive(msg) {
        const title = msg.title || "Notification";
        const body = msg.body || "";
        const severity = (msg.severity || "info");
        const kind = msg.kind || "alert";
        const text = body ? `${title}\n${body}` : title;
        setOpen(true);
        setMinimized(false);
        setTurns(prev => [...prev, {
                who: "assistant",
                text,
                ts: Date.now(),
                intent: `proactive_${kind}`,
                source: "fallback",
                ack: severity === "info" ? "📢 Heads up:" :
                    severity === "warning" ? "⚠️ Warning:" :
                        severity === "error" ? "🚨 Alert:" :
                            severity === "critical" ? "🔴 Critical:" : "📢",
            }]);
        if (msg.speak !== false && speakReplies) {
            const lang = language === "ko" ? "ko" : "en";
            speak(text, lang);
        }
    }
    // === Programmatic push API for host code ===
    useEffect(() => {
        if (typeof window === "undefined")
            return;
        window.__chatbotPush = (notification) => handleProactive({ ...notification, agentId: config.agentId });
        return () => { try {
            delete window.__chatbotPush;
        }
        catch { } };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [language, speakReplies, config.agentId]);
    // === Sensor passthrough — host app can call window.__chatbotPerceive(data, hint)
    // to feed arbitrary structured data (Health vitals, Helmet GPS, etc.) into the
    // chatbot. Module forwards as text into the next /chatbot/talk call.
    useEffect(() => {
        if (typeof window === "undefined")
            return;
        window.__chatbotPerceive = (data, hint) => {
            const text = typeof data === "string" ? data : JSON.stringify(data, null, 2);
            const summary = `Sensor / data input: ${hint || "(unspecified)"}\n${text}`;
            sendQuery(summary).catch(() => { });
        };
        return () => { try {
            delete window.__chatbotPerceive;
        }
        catch { } };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);
    // === Paste-image listener (clipboard images dropped into the chatbot) ===
    useEffect(() => {
        function onPaste(e) {
            if (!open || minimized)
                return;
            const items = e.clipboardData?.items;
            if (!items)
                return;
            for (let i = 0; i < items.length; i++) {
                const item = items[i];
                if (item.type.startsWith("image/")) {
                    const blob = item.getAsFile();
                    if (blob) {
                        addAttachment(blob, `pasted-${Date.now()}.png`, blob.type || "image/png");
                        e.preventDefault();
                    }
                }
            }
        }
        window.addEventListener("paste", onPaste);
        return () => window.removeEventListener("paste", onPaste);
    }, [open, minimized]);
    // Greeting on first user gesture
    useEffect(() => {
        if (hasGreeted)
            return;
        const greet = () => {
            if (hasGreeted)
                return;
            setHasGreeted(true);
            localStorage.setItem(greetingKey, "1");
            const lang = language === "ko" ? "ko" : "en";
            const text = pick(config.identity.greeting, lang, `Hi! I'm ${config.identity.name}. How can I help?`);
            setTurns([{ who: "assistant", text, ts: Date.now() }]);
            if (speakReplies)
                speak(text, lang);
        };
        const handler = () => greet();
        window.addEventListener("click", handler, { once: true });
        window.addEventListener("keydown", handler, { once: true });
        return () => {
            window.removeEventListener("click", handler);
            window.removeEventListener("keydown", handler);
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [hasGreeted]);
    // ---------------------------------------------------------------
    // Run each attached file through /chatbot/perceive — returns text
    // descriptions concatenated, so the TALK engine can reason over them.
    // ---------------------------------------------------------------
    async function perceiveAll(userHint) {
        if (attachments.length === 0)
            return "";
        const blocks = [];
        for (const att of attachments) {
            try {
                const fd = new FormData();
                const blob = att.file ?? att.blob;
                if (!blob)
                    continue;
                fd.append("file", blob, att.name);
                fd.append("user_hint", userHint);
                const res = await fetch(`${config.apiBase.replace(/\/$/, "")}/chatbot/perceive`, {
                    method: "POST",
                    body: fd,
                });
                if (!res.ok) {
                    blocks.push(`[Couldn't read ${att.name}: HTTP ${res.status}]`);
                    continue;
                }
                const data = await res.json();
                blocks.push(`[Attached ${data.kind || "file"} "${att.name}"]\n${data.content || ""}`);
            }
            catch (e) {
                blocks.push(`[Failed to perceive ${att.name}: ${e.message || e}]`);
            }
        }
        return blocks.join("\n\n");
    }
    // ---------------------------------------------------------------
    // Send a text query (typed OR transcribed) to /chatbot/talk
    // ---------------------------------------------------------------
    async function sendQuery(text) {
        const trimmed = text.trim();
        if (!trimmed && attachments.length === 0)
            return;
        const hadAttachments = attachments.length > 0;
        const attachmentNames = attachments.map(a => a.name);
        setError(null);
        // Display the user turn — show a placeholder for any attached files
        const displayText = hadAttachments
            ? (trimmed ? trimmed + "\n\n📎 " + attachmentNames.join(", ") : "📎 " + attachmentNames.join(", "))
            : trimmed;
        setTurns(prev => [...prev, { who: "user", text: displayText, ts: Date.now() }]);
        setState("thinking");
        const lang = language === "auto" ? detectLanguage(trimmed || "describe this") : language;
        // Perceive any attachments — convert them to text descriptions before sending to TALK
        let perceivedBlock = "";
        if (hadAttachments) {
            try {
                perceivedBlock = await perceiveAll(trimmed || "describe / summarize this");
            }
            catch (e) {
                setError(`Perception failed: ${e.message || e}`);
            }
            // Clear attachments after they've been processed
            setAttachments([]);
        }
        const fullQuery = perceivedBlock
            ? `${trimmed || "Please describe / summarize the attached content."}\n\n${perceivedBlock}`
            : trimmed;
        try {
            // Build conversation history (last 6 turns) for context-aware understanding.
            // Lets the chatbot resolve "it", "that", "again", "do it for X too", etc.
            const recent = turns.slice(-6).map(t => ({
                role: t.who === "user" ? "user" : "assistant",
                text: t.text,
                intent: t.intent,
            }));
            const currentPath = typeof window !== "undefined"
                ? window.location.pathname + window.location.hash
                : undefined;
            // ---------------------------------------------------------------
            // Shared post-response logic — runs once the full TalkResponse is
            // available, whether from single-shot ask() or after askStreaming
            // emits onComplete. `streamingTextAlreadyShown` skips re-setting
            // the text when streaming has already populated it incrementally.
            // ---------------------------------------------------------------
            const finalizeResponse = (resp, streamingTextAlreadyShown) => {
                const replyLang = resp.language === "ko" ? "ko" : "en";
                const needsScriptConfirm = resp.requiresConfirmation
                    && resp.action?.type === "script";
                const pendingScript = needsScriptConfirm && resp.action?.type === "script"
                    ? { code: resp.action.code, explanation: resp.action.explanation }
                    : undefined;
                const needsActionConfirm = resp.requiresConfirmation && !needsScriptConfirm;
                const pendingAction = needsActionConfirm
                    ? {
                        query: trimmed,
                        confirmText: resp.confirmText || "Confirm this action?",
                        intentName: resp.intent,
                    }
                    : undefined;
                if (streamingTextAlreadyShown) {
                    // Streaming path — text is already in the last assistant turn.
                    // Just attach metadata (intent / source / steps / pending*).
                    setTurns(prev => {
                        const updated = [...prev];
                        const lastIdx = updated.length - 1;
                        const last = updated[lastIdx];
                        if (last?.who === "assistant") {
                            updated[lastIdx] = {
                                ...last,
                                intent: resp.intent ?? last.intent,
                                source: resp.source ?? last.source,
                                ack: resp.ackReply || last.ack,
                                steps: resp.steps && resp.steps.length > 0 ? resp.steps : last.steps,
                                pendingScript,
                                pendingAction,
                            };
                        }
                        return updated;
                    });
                }
                else {
                    // Single-shot path — append a fresh assistant turn with full text.
                    setTurns(prev => [
                        ...prev,
                        {
                            who: "assistant",
                            text: resp.reply,
                            ts: Date.now(),
                            intent: resp.intent,
                            source: resp.source,
                            ack: resp.ackReply || undefined,
                            steps: resp.steps && resp.steps.length > 0 ? resp.steps : undefined,
                            pendingScript,
                            pendingAction,
                        },
                    ]);
                }
                // Two-phase voice: ack first, brief pause, then final reply
                const runActionAfterSpeech = () => {
                    if (needsScriptConfirm || needsActionConfirm)
                        return;
                    if (resp.action)
                        executeAction(resp.action);
                };
                const speakFinal = () => {
                    speak(resp.reply, replyLang, runActionAfterSpeech);
                };
                if (speakReplies && resp.ackReply) {
                    speak(resp.ackReply, replyLang, () => {
                        setTimeout(speakFinal, resp.steps && resp.steps.length > 0 ? 1500 : 350);
                    });
                }
                else if (speakReplies && resp.reply) {
                    speakFinal();
                }
                else {
                    runActionAfterSpeech();
                    setState("idle");
                }
            };
            // ---------------------------------------------------------------
            // Branch: streaming if config.streaming is set, else single-shot.
            // Both paths converge on finalizeResponse().
            // ---------------------------------------------------------------
            if (config.streaming) {
                // Append an empty assistant turn upfront — onToken mutates it as
                // deltas arrive so the user sees the reply growing word-by-word.
                setTurns(prev => [
                    ...prev,
                    { who: "assistant", text: "", ts: Date.now() },
                ]);
                await askStreaming(config, fullQuery || trimmed, lang, {
                    onToken: (delta) => {
                        setTurns(prev => {
                            const updated = [...prev];
                            const lastIdx = updated.length - 1;
                            const last = updated[lastIdx];
                            if (last?.who === "assistant") {
                                updated[lastIdx] = { ...last, text: last.text + delta };
                            }
                            return updated;
                        });
                    },
                    onIntent: (intent) => {
                        setTurns(prev => {
                            const updated = [...prev];
                            const lastIdx = updated.length - 1;
                            const last = updated[lastIdx];
                            if (last?.who === "assistant") {
                                updated[lastIdx] = { ...last, intent };
                            }
                            return updated;
                        });
                    },
                    onComplete: (final) => {
                        finalizeResponse(final, /* streamingTextAlreadyShown */ true);
                    },
                    onError: (err) => {
                        setError(`Streaming failed: ${err.message}`);
                        setState("error");
                    },
                }, { history: recent, currentPath });
            }
            else {
                const resp = await ask(config, fullQuery || trimmed, lang, { history: recent, currentPath });
                finalizeResponse(resp, /* streamingTextAlreadyShown */ false);
            }
        }
        catch (e) {
            setError(`Couldn't reach ${config.identity.name}: ${e.message || e}`);
            setState("error");
        }
    }
    /** Built-in UI commands every host gets for free — host can override via `commands` prop. */
    function builtinCommand(cmd) {
        switch (cmd) {
            case "scroll_top": return () => window.scrollTo({ top: 0, behavior: "smooth" });
            case "scroll_bottom": return () => window.scrollTo({ top: document.body.scrollHeight, behavior: "smooth" });
            case "refresh": return () => window.location.reload();
            case "go_back": return () => window.history.back();
            case "go_forward": return () => window.history.forward();
            case "close_chatbot": return () => { setOpen(false); setMinimized(true); };
            case "minimize_chatbot": return () => setMinimized(true);
            case "open_chatbot": return () => { setOpen(true); setMinimized(false); };
            case "clear_chat": return () => setTurns([]);
            case "stop_speaking": return () => { try {
                speechSynthesis.cancel();
            }
            catch { } ; setState("idle"); };
            default: return null;
        }
    }
    /**
     * Execute an action returned by /chatbot/talk. Navigation is delegated to
     * the host app via the onAction prop. Triggers and data-queries are executed
     * directly here so the host app doesn't have to handle every action type.
     */
    async function executeAction(action) {
        if (action.type === "navigate") {
            // External URL → open in new tab; internal → delegate to host router
            if (action.external && action.to) {
                try {
                    window.open(action.to, "_blank", "noopener,noreferrer");
                }
                catch (e) {
                    console.warn("[Chatbot] external open failed:", e);
                }
                return;
            }
            onAction?.(action);
            return;
        }
        if (action.type === "script") {
            // Should never reach here for unconfirmed scripts (we pause for user click).
            // But if action arrives without confirmation flag, run it directly.
            try {
                // eslint-disable-next-line no-new-func
                const fn = new Function(action.code);
                fn();
                console.log("[Chatbot] script executed:", action.code.slice(0, 80));
            }
            catch (e) {
                console.warn("[Chatbot] script error:", e);
            }
            return;
        }
        if (action.type === "trigger" || action.type === "data_query") {
            try {
                await fetch(`${config.apiBase.replace(/\/$/, "")}${action.endpoint}`, {
                    method: action.method || "POST",
                    headers: { "Content-Type": "application/json" },
                });
            }
            catch (e) {
                console.warn("[Chatbot] action trigger failed:", e);
            }
            return;
        }
        if (action.type === "ui_command") {
            const cmd = action.command;
            // Host-app-provided handlers take precedence over built-ins
            const hostFn = commands?.[cmd];
            if (hostFn) {
                try {
                    await hostFn(action.params);
                }
                catch (e) {
                    console.warn("[Chatbot] ui_command failed:", e);
                }
                return;
            }
            const builtin = builtinCommand(cmd);
            if (builtin) {
                try {
                    builtin();
                }
                catch (e) {
                    console.warn("[Chatbot] builtin command failed:", e);
                }
                return;
            }
            console.warn(`[Chatbot] ui_command '${cmd}' has no handler`);
            return;
        }
        if (action.type === "workflow") {
            // Workflow steps were already executed server-side; nothing to do client-side
            return;
        }
        // speak_only — nothing else to do
    }
    function submitText() {
        const t = textInput.trim();
        if (!t && attachments.length === 0)
            return;
        setTextInput("");
        sendQuery(t);
    }
    // ---------------------------------------------------------------
    // Voice capture — MediaRecorder + server-side transcription
    // ---------------------------------------------------------------
    const mediaRef = useRef(null);
    const streamRef = useRef(null);
    const stopTimerRef = useRef(null);
    async function startListening() {
        setError(null);
        if (!navigator.mediaDevices || !window.MediaRecorder) {
            setError("Voice recording not supported in this browser.");
            return;
        }
        let stream;
        try {
            stream = await navigator.mediaDevices.getUserMedia({
                audio: { echoCancellation: true, noiseSuppression: false, autoGainControl: true },
            });
        }
        catch {
            setError("Microphone access denied.");
            return;
        }
        streamRef.current = stream;
        const mimeOpts = ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus", ""];
        const mime = mimeOpts.find(m => !m || MediaRecorder.isTypeSupported(m)) || "";
        const recorder = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
        mediaRef.current = recorder;
        const chunks = [];
        recorder.ondataavailable = (e) => { if (e.data?.size)
            chunks.push(e.data); };
        recorder.onstop = async () => {
            try {
                stream.getTracks().forEach(t => t.stop());
            }
            catch { }
            streamRef.current = null;
            mediaRef.current = null;
            if (stopTimerRef.current) {
                clearTimeout(stopTimerRef.current);
                stopTimerRef.current = null;
            }
            const blob = new Blob(chunks, { type: mime || "audio/webm" });
            if (blob.size < 1000) {
                setError("Audio too short.");
                setState("idle");
                return;
            }
            setState("thinking");
            try {
                const { transcript } = await transcribe(config, blob);
                if (!transcript) {
                    setError("I didn't catch that.");
                    setState("idle");
                    return;
                }
                sendQuery(transcript);
            }
            catch (e) {
                setError(`Transcription failed: ${e.message || e}`);
                setState("idle");
            }
        };
        setState("listening");
        recorder.start();
        stopTimerRef.current = window.setTimeout(() => {
            if (recorder.state === "recording") {
                try {
                    recorder.stop();
                }
                catch { }
            }
        }, 7000);
    }
    function stopListening() {
        try {
            mediaRef.current?.stop();
        }
        catch { }
        if (state === "listening")
            setState("idle");
    }
    // ---------------------------------------------------------------
    // Camera capture — live photo via getUserMedia → JPEG → attachment
    // ---------------------------------------------------------------
    async function openCamera() {
        setError(null);
        if (!navigator.mediaDevices) {
            setError("Camera not supported.");
            return;
        }
        try {
            const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" } });
            cameraStreamRef.current = stream;
            setShowCamera(true);
            // Wait for next render to attach to <video>
            setTimeout(() => {
                if (cameraVideoRef.current) {
                    cameraVideoRef.current.srcObject = stream;
                    cameraVideoRef.current.play().catch(() => { });
                }
            }, 100);
        }
        catch (e) {
            setError(`Camera access denied: ${e.message || e}`);
        }
    }
    function closeCamera() {
        try {
            cameraStreamRef.current?.getTracks().forEach(t => t.stop());
        }
        catch { }
        cameraStreamRef.current = null;
        setShowCamera(false);
    }
    function capturePhoto() {
        if (!cameraVideoRef.current)
            return;
        const v = cameraVideoRef.current;
        const canvas = document.createElement("canvas");
        canvas.width = v.videoWidth || 640;
        canvas.height = v.videoHeight || 480;
        const ctx = canvas.getContext("2d");
        if (!ctx)
            return;
        ctx.drawImage(v, 0, 0, canvas.width, canvas.height);
        canvas.toBlob(blob => {
            if (blob)
                addAttachment(blob, `photo-${Date.now()}.jpg`, "image/jpeg");
            closeCamera();
        }, "image/jpeg", 0.85);
    }
    // ---------------------------------------------------------------
    // TTS
    // ---------------------------------------------------------------
    function speak(text, lang, onDone) {
        if (typeof window === "undefined" || !("speechSynthesis" in window)) {
            onDone?.();
            return;
        }
        setState("speaking");
        try {
            speechSynthesis.cancel();
        }
        catch { }
        const u = new SpeechSynthesisUtterance(text);
        u.lang = lang === "ko" ? "ko-KR" : "en-US";
        u.rate = 1.05;
        if (config.identity.ttsVoice) {
            const v = speechSynthesis.getVoices().find(x => x.name === config.identity.ttsVoice);
            if (v)
                u.voice = v;
        }
        else {
            const v = speechSynthesis.getVoices().find(x => x.lang.startsWith(u.lang));
            if (v)
                u.voice = v;
        }
        u.onend = () => { setState("idle"); onDone?.(); };
        u.onerror = () => { setState("idle"); onDone?.(); };
        speechSynthesis.speak(u);
    }
    function stopSpeaking() {
        try {
            speechSynthesis.cancel();
        }
        catch { }
        setState("idle");
    }
    // ---------------------------------------------------------------
    // UI
    // ---------------------------------------------------------------
    const stateLabel = state === "idle" ? "Ready" :
        state === "thinking" ? "Thinking..." :
            state === "listening" ? "Listening..." :
                state === "speaking" ? "Speaking..." :
                    "Error";
    const stateIcon = state === "thinking" ? "💭" :
        state === "listening" ? "🎙️" :
            state === "speaking" ? "🔊" :
                "💬";
    // Minimized launcher
    if (!open || minimized) {
        return (_jsx("button", { onClick: () => { setOpen(true); setMinimized(false); }, className: `fixed ${positionClass} w-16 h-16 rounded-full text-white text-[28px] flex items-center justify-center shadow-2xl hover:scale-105 transition-all z-[200]`, style: { background: `linear-gradient(135deg, ${primary}, ${accent})` }, title: `${config.identity.name} · ${stateLabel}`, children: stateIcon }));
    }
    return (_jsxs("div", { className: `fixed ${positionClass} flex flex-col z-[200] bg-white text-gray-900 border border-gray-200 ${className || ""}`, style: {
            width: panelW,
            height: panelH,
            maxWidth: "calc(100vw - 32px)",
            maxHeight: "calc(100vh - 48px)",
            borderRadius: radiusPx,
            boxShadow: "0 20px 60px rgba(0,0,0,0.25)",
            fontFamily: "inherit",
            position: "fixed",
        }, onDragOver: e => { e.preventDefault(); setIsDragging(true); }, onDragLeave: e => { e.preventDefault(); setIsDragging(false); }, onDrop: e => {
            e.preventDefault();
            setIsDragging(false);
            const files = Array.from(e.dataTransfer.files || []);
            files.forEach(f => addAttachment(f, f.name, f.type || "application/octet-stream"));
        }, children: [_jsxs("div", { className: "px-5 py-4 text-white flex items-center justify-between", style: {
                    borderTopLeftRadius: radiusPx,
                    borderTopRightRadius: radiusPx,
                    background: `linear-gradient(90deg, ${primary}, ${accent})`,
                }, children: [_jsxs("div", { className: "flex items-center gap-3", children: [_jsx("div", { className: "text-[26px]", children: stateIcon }), _jsxs("div", { children: [_jsx("div", { className: "text-[16px] font-bold", children: config.identity.name }), _jsx("div", { className: "text-[11px] opacity-90", children: stateLabel })] })] }), _jsxs("div", { className: "flex items-center gap-1", children: [_jsx("button", { onClick: () => setMinimized(true), className: "opacity-80 hover:opacity-100 text-[18px] px-1", title: "Minimize", children: "\u2212" }), _jsx("button", { onClick: () => setOpen(false), className: "opacity-80 hover:opacity-100 text-[20px] px-1", title: "Close", children: "\u00D7" })] })] }), _jsxs("div", { className: "px-5 py-2.5 border-b border-gray-200 flex items-center gap-3 text-[12px] flex-wrap", children: [_jsx("label", { className: "text-gray-500 whitespace-nowrap", children: "\uD83C\uDF0D Language:" }), _jsxs("select", { value: language, onChange: e => setLanguage(e.target.value), className: "bg-gray-50 border border-gray-300 rounded px-2 py-1 text-[12px]", children: [_jsx("option", { value: "auto", children: "Auto" }), _jsx("option", { value: "en", children: "English" }), _jsx("option", { value: "ko", children: "\uD55C\uAD6D\uC5B4" })] })] }), _jsxs("div", { className: "flex-1 overflow-y-auto p-4 space-y-2 min-h-[200px]", children: [turns.length === 0 && (_jsxs("div", { className: "text-center py-6 text-[12px] text-gray-500 space-y-3", children: [_jsx("div", { className: "text-[40px]", children: "\uD83D\uDC4B" }), _jsxs("div", { className: "text-[14px] font-semibold text-gray-700", children: ["Hi! I'm ", config.identity.name, "."] }), _jsx("div", { className: "text-[11px]", children: "Speak or type naturally \u2014 I'll figure out what you need." })] })), turns.map((t, i) => (_jsx("div", { className: `flex ${t.who === "user" ? "justify-end" : "justify-start"}`, children: _jsxs("div", { className: `max-w-[85%] flex flex-col gap-1.5 ${t.who === "user" ? "items-end" : "items-start"}`, children: [t.ack && t.who === "assistant" && (_jsxs("div", { className: "rounded-2xl px-3 py-2 text-[12px] italic bg-blue-50 text-blue-700 rounded-bl-md border border-blue-100", children: ["\uD83D\uDCAC ", t.ack] })), t.steps && t.steps.length > 0 && (_jsxs("div", { className: "rounded-xl bg-gray-50 border border-gray-200 px-3 py-2 space-y-1.5 w-full min-w-[280px]", children: [_jsxs("div", { className: "text-[10px] font-semibold text-gray-500 uppercase tracking-wide", children: ["Workflow (", t.steps.length, " steps)"] }), t.steps.map((s, si) => (_jsxs("div", { className: "flex items-center gap-2 text-[12px]", children: [_jsx("span", { className: `text-[14px] ${s.status === "running" ? "animate-pulse" : ""}`, children: s.icon }), _jsx("span", { className: `flex-1 ${s.status === "done" ? "text-emerald-600" :
                                                        s.status === "error" ? "text-red-500" :
                                                            s.status === "warn" ? "text-amber-500" :
                                                                "text-gray-700"}`, children: s.label }), s.status === "done" && _jsx("span", { className: "text-emerald-500", children: "\u2713" }), s.status === "running" && (_jsxs("span", { className: "flex gap-0.5", children: [_jsx("span", { className: "w-1 h-1 rounded-full animate-bounce", style: { background: primary, animationDelay: "0ms" } }), _jsx("span", { className: "w-1 h-1 rounded-full animate-bounce", style: { background: primary, animationDelay: "150ms" } }), _jsx("span", { className: "w-1 h-1 rounded-full animate-bounce", style: { background: primary, animationDelay: "300ms" } })] }))] }, si)))] })), _jsxs("div", { className: `rounded-2xl px-3.5 py-2.5 text-[13px] leading-relaxed ${t.who === "user"
                                        ? "text-white rounded-br-md"
                                        : "bg-gray-100 text-gray-900 rounded-bl-md"}`, style: t.who === "user" ? { background: primary } : undefined, children: [t.text, t.who === "assistant" && t.intent && (_jsxs("div", { className: "text-[9px] opacity-50 mt-0.5", children: [t.intent, t.source ? ` · ${t.source}` : ""] }))] }), t.pendingAction && (_jsxs("div", { className: "rounded-xl bg-amber-50 border border-amber-200 p-3 w-full space-y-2", children: [_jsx("div", { className: "text-[12px] font-semibold text-amber-900", children: "\u26A0\uFE0F Confirm before sending" }), _jsx("div", { className: "text-[12px] text-amber-900", children: t.pendingAction.confirmText }), _jsxs("div", { className: "flex gap-2", children: [_jsx("button", { onClick: async () => {
                                                        const q = t.pendingAction.query;
                                                        // Clear the pending UI immediately so the user can't double-click
                                                        setTurns(prev => prev.map((x, j) => j === i ? { ...x, pendingAction: undefined } : x));
                                                        // Re-issue the query with confirmed=true
                                                        try {
                                                            setState("thinking");
                                                            const url = `${config.apiBase.replace(/\/$/, "")}/chatbot/talk`;
                                                            const recent = turns.slice(-6).map(tr => ({
                                                                role: tr.who === "user" ? "user" : "assistant",
                                                                text: tr.text,
                                                                intent: tr.intent,
                                                            }));
                                                            const res = await fetch(url, {
                                                                method: "POST",
                                                                headers: { "Content-Type": "application/json" },
                                                                body: JSON.stringify({
                                                                    query: q,
                                                                    language,
                                                                    agentId: config.agentId,
                                                                    intents: (config.intents || []).map(it => ({
                                                                        name: it.name,
                                                                        description: it.description,
                                                                        examples: [...(it.examples?.en || []), ...(it.examples?.ko || [])],
                                                                        requires_confirmation: it.requiresConfirmation || false,
                                                                    })),
                                                                    knowledgeBase: config.knowledgeBase,
                                                                    history: recent,
                                                                    currentPath: typeof window !== "undefined" ? window.location.pathname : undefined,
                                                                    confirmed: true,
                                                                }),
                                                            });
                                                            const data = await res.json();
                                                            setTurns(prev => [...prev, {
                                                                    who: "assistant",
                                                                    text: data.reply || "Done.",
                                                                    ts: Date.now(),
                                                                    intent: data.intent,
                                                                    source: data.source,
                                                                }]);
                                                            if (speakReplies && data.reply)
                                                                speak(data.reply, language === "ko" ? "ko" : "en");
                                                            else
                                                                setState("idle");
                                                            if (data.action)
                                                                executeAction(data.action);
                                                        }
                                                        catch (e) {
                                                            setError(`Confirm failed: ${e.message || e}`);
                                                            setState("idle");
                                                        }
                                                    }, className: "flex-1 py-2 text-white text-[12px] font-semibold rounded-lg hover:opacity-90", style: { background: primary }, children: "\u2713 Confirm" }), _jsx("button", { onClick: () => {
                                                        setTurns(prev => prev.map((x, j) => j === i ? { ...x, pendingAction: undefined } : x));
                                                    }, className: "px-4 py-2 text-[12px] font-semibold rounded-lg bg-white border border-gray-300 text-gray-700 hover:bg-gray-50", children: "\u2717 Cancel" })] })] })), t.pendingScript && (_jsxs("div", { className: "rounded-xl bg-amber-50 border border-amber-200 p-3 w-full space-y-2", children: [_jsx("div", { className: "text-[11px] font-semibold text-amber-900", children: "\u2699\uFE0F Generated script \u2014 review before running" }), _jsx("pre", { className: "text-[10px] bg-white border border-amber-100 rounded p-2 overflow-x-auto whitespace-pre-wrap font-mono text-gray-800", children: t.pendingScript.code }), _jsxs("div", { className: "flex gap-2", children: [_jsx("button", { onClick: () => {
                                                        const code = t.pendingScript.code;
                                                        try {
                                                            // eslint-disable-next-line no-new-func
                                                            const fn = new Function(code);
                                                            fn();
                                                            // Mark this turn as run (clear pendingScript)
                                                            setTurns(prev => prev.map((x, j) => j === i ? { ...x, pendingScript: undefined } : x));
                                                        }
                                                        catch (e) {
                                                            setError(`Script error: ${e.message || e}`);
                                                        }
                                                    }, className: "flex-1 py-2 text-white text-[12px] font-semibold rounded-lg hover:opacity-90", style: { background: primary }, children: "\u2713 Run" }), _jsx("button", { onClick: () => {
                                                        setTurns(prev => prev.map((x, j) => j === i ? { ...x, pendingScript: undefined } : x));
                                                    }, className: "px-4 py-2 text-[12px] font-semibold rounded-lg bg-white border border-gray-300 text-gray-700 hover:bg-gray-50", children: "\u2717 Cancel" })] })] }))] }) }, i))), state === "thinking" && (_jsx("div", { className: "flex justify-start", children: _jsx("div", { className: "bg-gray-100 px-3.5 py-2.5 rounded-2xl rounded-bl-md", children: _jsxs("div", { className: "flex gap-1", children: [_jsx("span", { className: "w-1.5 h-1.5 bg-amber-500 rounded-full animate-bounce", style: { animationDelay: "0ms" } }), _jsx("span", { className: "w-1.5 h-1.5 bg-amber-500 rounded-full animate-bounce", style: { animationDelay: "150ms" } }), _jsx("span", { className: "w-1.5 h-1.5 bg-amber-500 rounded-full animate-bounce", style: { animationDelay: "300ms" } })] }) }) })), error && (_jsx("div", { className: "text-[11px] text-red-600 bg-red-50 rounded-lg px-3 py-2 border border-red-200", children: error }))] }), isDragging && (_jsx("div", { className: "absolute inset-0 z-[210] flex items-center justify-center pointer-events-none rounded-2xl", style: { background: "rgba(99,102,241,0.15)", border: "3px dashed #6366F1" }, children: _jsx("div", { className: "bg-white rounded-xl px-6 py-4 shadow-lg text-[14px] font-semibold text-indigo-700", children: "\uD83D\uDCCE Drop file to attach" }) })), showCamera && (_jsxs("div", { className: "absolute inset-0 z-[220] bg-black flex flex-col rounded-2xl overflow-hidden", children: [_jsxs("div", { className: "px-4 py-3 text-white flex items-center justify-between", style: { background: primary }, children: [_jsx("span", { className: "font-bold", children: "\uD83D\uDCF7 Take a photo" }), _jsx("button", { onClick: closeCamera, className: "text-[20px]", children: "\u00D7" })] }), _jsx("video", { ref: cameraVideoRef, className: "flex-1 w-full bg-black object-cover", muted: true, playsInline: true }), _jsxs("div", { className: "p-3 flex gap-2", children: [_jsx("button", { onClick: closeCamera, className: "flex-1 py-2.5 bg-gray-200 text-gray-800 rounded-lg text-[13px] font-semibold", children: "Cancel" }), _jsx("button", { onClick: capturePhoto, className: "flex-1 py-2.5 text-white rounded-lg text-[13px] font-semibold", style: { background: primary }, children: "\uD83D\uDCF8 Capture" })] })] })), attachments.length > 0 && (_jsx("div", { className: "border-t border-gray-200 px-3 py-2 flex gap-2 overflow-x-auto", children: attachments.map(att => (_jsxs("div", { className: "relative shrink-0 group", children: [att.preview ? (_jsx("img", { src: att.preview, alt: att.name, className: "h-14 w-14 object-cover rounded-lg border border-gray-300" })) : (_jsxs("div", { className: "h-14 w-20 px-2 bg-gray-100 border border-gray-300 rounded-lg flex flex-col items-center justify-center", children: [_jsx("div", { className: "text-[18px]", children: "\uD83D\uDCC4" }), _jsx("div", { className: "text-[9px] text-gray-600 truncate w-full text-center", children: att.name.split(".").pop()?.toUpperCase() })] })), _jsx("button", { onClick: () => removeAttachment(att.id), className: "absolute -top-1 -right-1 bg-red-500 text-white text-[10px] rounded-full w-4 h-4 flex items-center justify-center hover:bg-red-600", title: `Remove ${att.name}`, children: "\u00D7" }), _jsx("div", { className: "absolute -bottom-1 left-0 right-0 text-[9px] text-center text-gray-500 truncate", children: att.name })] }, att.id))) })), _jsx("input", { ref: fileInputRef, type: "file", multiple: true, accept: "image/*,.pdf,.xlsx,.xls,.csv,.docx,.doc,.txt,.md,.json", className: "hidden", onChange: e => {
                    const files = Array.from(e.target.files || []);
                    files.forEach(f => addAttachment(f, f.name, f.type || "application/octet-stream"));
                    if (e.target)
                        e.target.value = ""; // allow re-selecting same file
                } }), _jsxs("div", { className: "border-t border-gray-200 p-4 space-y-2", children: [_jsx("div", { className: "flex gap-2", children: state === "listening" ? (_jsxs("button", { onClick: stopListening, className: "flex-1 py-3 bg-red-500 text-white rounded-xl text-[14px] font-semibold hover:bg-red-600 flex items-center justify-center gap-2", children: [_jsx("span", { className: "w-2.5 h-2.5 bg-white rounded-full animate-pulse" }), " Stop listening"] })) : state === "speaking" ? (_jsx("button", { onClick: stopSpeaking, className: "flex-1 py-3 bg-amber-500 text-white rounded-xl text-[14px] font-semibold hover:bg-amber-600", children: "Stop speaking" })) : (_jsx("button", { onClick: startListening, disabled: state === "thinking", className: "flex-1 py-3 text-white rounded-xl text-[14px] font-semibold hover:opacity-90 disabled:opacity-50 flex items-center justify-center gap-2", style: { background: `linear-gradient(90deg, ${primary}, ${accent})` }, children: "\uD83C\uDFA4 Tap to talk" })) }), _jsxs("div", { className: "flex gap-2 items-center", children: [_jsx("button", { onClick: () => fileInputRef.current?.click(), className: "px-2.5 py-2.5 bg-gray-100 hover:bg-gray-200 border border-gray-300 rounded-lg text-[14px]", title: "Attach a file (image, PDF, Excel, CSV)", children: "\uD83D\uDCCE" }), _jsx("button", { onClick: openCamera, className: "px-2.5 py-2.5 bg-gray-100 hover:bg-gray-200 border border-gray-300 rounded-lg text-[14px]", title: "Take a photo with the camera", children: "\uD83D\uDCF7" }), _jsx("input", { type: "text", value: textInput, onChange: e => setTextInput(e.target.value), onKeyDown: e => { if (e.key === "Enter")
                                    submitText(); }, placeholder: attachments.length > 0 ? `Ask about your ${attachments.length} attachment(s)...` : "Or type a question...", className: "flex-1 px-3 py-2.5 bg-gray-50 border border-gray-300 rounded-lg text-[12px] focus:outline-none focus:border-blue-400" }), _jsx("button", { onClick: submitText, disabled: (!textInput.trim() && attachments.length === 0) || state === "thinking", className: "px-4 py-2.5 text-white rounded-lg text-[12px] font-medium hover:opacity-90 disabled:opacity-50", style: { background: primary }, children: "Send" })] })] })] }));
}
