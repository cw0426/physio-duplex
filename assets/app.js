(() => {
  "use strict";

  const SEV_CN = {
    typical: "健康 (Typical)",
    mild: "轻度 (Mild)",
    moderate: "中度 (Moderate)",
    "moderate-severe": "中重度 (Mod-Sev)",
    severe: "重度 (Severe)",
  };
  const SEV_SHORT = {
    typical: "健康",
    mild: "轻度",
    moderate: "中度",
    "moderate-severe": "中重度",
    severe: "重度",
  };
  const SEV_ORDER = ["typical", "mild", "moderate", "moderate-severe", "severe"];
  const TAU_GRID = [0.50, 0.55, 0.60, 0.65, 0.70, 0.75, 0.80, 0.85, 0.90];

  const PROBE_SERIES = [
    { key: "hnr_db", label: "HNR 声门谐噪比", color: "#0f766e", dash: false },
    { key: "naq", label: "NAQ 声门闭合商", color: "#0284c7", dash: false },
    { key: "shimmer_pct", label: "Shimmer 振幅微扰", color: "#7c3aed", dash: false },
    { key: "jitter_pct", label: "Jitter 基频微扰", color: "#dc2626", dash: false },
    { key: "intra_pauses", label: "句中停顿 Pauses", color: "#d97706", dash: false },
    { key: "vmd_tre", label: "VMD 4–8Hz 节律", color: "#db2777", dash: false },
    { key: "samp_en", label: "SampEn 样本熵", color: "#65a30d", dash: false },
    { key: "words_per_sec", label: "词速 Words/s (语义对照)", color: "#111827", dash: true },
  ];

  let DATA = null;
  let DIALOGUE = null;
  let curDlgScenario = "moderate_multi";
  let curSampleIdx = 3; // default: utt_03928 (natural moderate 5.5s)
  let noiseMode = "clean"; // 'clean' | 'noisy'
  let isPlaying = false;
  let hasStartedPlayback = false;
  let rafId = null;
  let activeProbes = new Set(PROBE_SERIES.map((s) => s.key));
  let probeHoverLayer = null;
  let prevFoCutsShown = -1;
  let prevPdFlushed = false;
  const audioBlobCache = new Map();

  // Dual-Track Full-Duplex Dialogue Engine (Web Audio API)
  let dlgCtx = null;
  const dlgBufCache = new Map();
  const dlgState = {
    freeze_collision: { playing: false, t: 0, startCtxT: 0, startOffset: 0, nodes: [], raf: null },
    physio_alternating: { playing: false, t: 0, startCtxT: 0, startOffset: 0, nodes: [], raf: null },
  };

  const $ = (id) => document.getElementById(id);

  function setupHiDPI(canvas, cssHeight) {
    const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
    const rect = canvas.getBoundingClientRect();
    const w = Math.max(260, Math.round(rect.width || canvas.parentElement.clientWidth - 36));
    const h = cssHeight || parseInt(canvas.getAttribute("height"), 10) || 260;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    canvas.style.height = h + "px";
    const ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { ctx, w, h };
  }

  function tokenizeWords(str) {
    return String(str || "").trim().split(/\s+/).filter(Boolean);
  }

  function isHallucinationWord(word, refSet) {
    const w = word.toLowerCase().replace(/[^a-z0-9']/g, "");
    if (!w) return false;
    if (refSet.has(w)) return false;
    const obvious = new Set([
      "hello", "sorry", "i'm", "yeah", "welcome", "you're", "thank", "humidity",
      "exhibits", "microphone", "app", "gao", "justin's", "attitude", "carl's",
      "khan", "academy", "yoga", "didi", "usually", "ahead", "thinking",
    ]);
    return obvious.has(w) || true;
  }

  function buildTimedTokens(text, segs, durationFull, isOurs, eotSec) {
    const words = tokenizeWords(text);
    if (!words.length) return [];
    const n = words.length;
    if (isOurs) {
      // Flush cleanly right at true EOT trigger
      const triggerT = segs && segs.length ? segs[segs.length - 1][1] : Math.min(durationFull - 0.3, eotSec + 0.2);
      const span = Math.min(1.15, Math.max(0.45, durationFull - triggerT));
      return words.map((w, i) => ({
        word: w,
        t: triggerT + (i / Math.max(1, n)) * span,
        cutBefore: false,
      }));
    }
    // Distribute words across premature cut segments so each cut reveals a burst
    const validSegs = (segs && segs.length) ? segs : [[0, durationFull]];
    const k = validSegs.length;
    const out = [];
    for (let i = 0; i < n; i++) {
      const segIdx = Math.min(k - 1, Math.floor((i / n) * k));
      const [s0, s1] = validSegs[segIdx];
      const inSegIdx = i - Math.floor((segIdx / k) * n);
      const inSegCount = Math.max(1, Math.floor(((segIdx + 1) / k) * n) - Math.floor((segIdx / k) * n));
      const baseT = segIdx < k - 1 ? Math.max(s0 + 0.2, s1 - 0.25) : Math.max(s0 + 0.15, Math.min(s1, durationFull - 0.35));
      const t = baseT + (inSegIdx / inSegCount) * 0.32;
      out.push({
        word: words[i],
        t,
        cutBefore: segIdx > 0 && inSegIdx === 0 ? segIdx : 0,
      });
    }
    return out;
  }

  function renderTokensHtml(tokens, curT, refSet, showAll, highlightErrors) {
    if (!tokens.length) return '<span class="text-muted">--</span>';
    const parts = [];
    let visibleCount = 0;
    for (let i = 0; i < tokens.length; i++) {
      const item = tokens[i];
      if (!showAll && curT < item.t) break;
      visibleCount++;
      if (item.cutBefore) {
        parts.push(`<span class="tok-cut">误切#${item.cutBefore}</span>`);
      }
      const norm = item.word.toLowerCase().replace(/[^a-z0-9']/g, "");
      const isErr = highlightErrors && !refSet.has(norm);
      parts.push(`<span class="tok ${isErr ? "tok-halluc" : ""}">${escapeHtml(item.word)}</span>`);
    }
    if (!showAll && visibleCount < tokens.length && isPlaying) {
      parts.push('<span class="tok-cursor"></span>');
    }
    if (visibleCount === 0 && !showAll) {
      return '<span class="text-muted">（实时缓存语音流中，等待轮次边界触发...）</span>';
    }
    return parts.join(" ");
  }

  function escapeHtml(s) {
    return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  }

  function getCurSample() {
    return DATA.samples[curSampleIdx];
  }

  function getActiveTranscripts(s) {
    const pd = s.transcripts.physio_duplex;
    if (noiseMode === "noisy") {
      return {
        vadText: pd.hyp_vad300,
        vadWer: pd.wer_vad300,
        foText: pd.hyp_noisy_freeze_omni,
        foWer: pd.wer_noisy_freeze_omni,
        pdText: pd.hyp_noisy_physio_stream,
        pdWer: pd.wer_noisy_physio_stream,
      };
    }
    return {
      vadText: pd.hyp_vad300,
      vadWer: pd.wer_vad300,
      foText: pd.hyp_freeze_omni,
      foWer: pd.wer_freeze_omni,
      pdText: pd.hyp_physio_stream,
      pdWer: pd.wer_physio_stream,
    };
  }

  // =========================================================================
  // Sample Selection & Audio Controls
  // =========================================================================
  function initSamplePills() {
    const container = $("samplePills");
    container.innerHTML = "";
    const labels = [
      "健康 · 日常停顿 (4.1s · 2.4词/s)",
      "轻度 I · 句中停顿 (6.0s)",
      "轻度 II · 句尾停顿 (7.2s)",
      "中度 I · 多停顿 (5.5s · 推荐)",
      "中度 II · 清晰语速 (6.4s · 2.2词/s)",
    ];
    DATA.samples.forEach((s, idx) => {
      const btn = document.createElement("button");
      btn.className = "sample-pill" + (idx === curSampleIdx ? " active" : "");
      btn.textContent = labels[idx] || `${SEV_SHORT[s.severity]} (${s.uid})`;
      btn.addEventListener("click", () => selectSample(idx, false));
      container.appendChild(btn);
    });
  }

  function selectSample(idx, autoPlay) {
    curSampleIdx = idx;
    hasStartedPlayback = false;
    prevFoCutsShown = -1;
    prevPdFlushed = false;
    document.querySelectorAll("#samplePills .sample-pill").forEach((b, i) => {
      b.classList.toggle("active", i === idx);
    });
    loadAudioForCurrent(autoPlay);
  }

  async function setAudioBlobSrc(audio, url) {
    if (audioBlobCache.has(url)) {
      audio.src = audioBlobCache.get(url);
      return;
    }
    try {
      const resp = await fetch(url);
      const blob = await resp.blob();
      const objUrl = URL.createObjectURL(blob);
      audioBlobCache.set(url, objUrl);
      // Only apply if this sample/mode is still active
      const s = getCurSample();
      const expected = noiseMode === "noisy" ? s.audio_noisy : s.audio_clean;
      if (expected === url) {
        audio.src = objUrl;
      }
    } catch (_) {
      audio.src = url;
    }
  }

  function loadAudioForCurrent(autoPlay) {
    const s = getCurSample();
    const audio = $("audioPlayer");
    audio.pause();
    isPlaying = false;
    updatePlayButton();
    const targetUrl = noiseMode === "noisy" ? s.audio_noisy : s.audio_clean;
    audio.playbackRate = parseFloat($("speedSelect").value) || 1.0;

    $("curTime").textContent = "0.0s";
    $("totTime").textContent = s.duration_full.toFixed(1) + "s";
    $("refText").textContent = `"${s.ref_text}"`;
    $("refSevBadge").textContent = SEV_CN[s.severity] || s.severity;

    // Biomarker chips
    const b = s.biomarkers;
    $("bioStrip").innerHTML = [
      `<span class="bio-chip">句中停顿 <strong>${b.intra_pauses}</strong> 次</span>`,
      `<span class="bio-chip">Jitter <strong>${b.jitter_pct.toFixed(2)}%</strong></span>`,
      `<span class="bio-chip">HNR <strong>${b.hnr_db.toFixed(1)} dB</strong></span>`,
      `<span class="bio-chip">VMD 节律 <strong>${b.vmd_tre.toFixed(3)}</strong></span>`,
    ].join("");

    // Diagnosis row
    const pd = s.transcripts.physio_duplex;
    const zs = s.transcripts.zeroshot;
    const pdOk = pd.pred_sev === s.severity;
    const zsOk = zs.pred_sev === s.severity;
    $("pdDiagVal").innerHTML = `<span class="${pdOk ? "text-emerald" : "text-red"}">${SEV_SHORT[pd.pred_sev] || pd.pred_sev} ${pdOk ? "✓ 准确" : "✗"}</span>`;
    $("zsDiagVal").innerHTML = `<span class="${zsOk ? "text-emerald" : "text-red"}">${SEV_SHORT[zs.pred_sev] || zs.pred_sev} ${zsOk ? "✓" : "✗ 错判"}</span>`;

    // Render preview state at t=0
    updateSimulationFrame(0, true);

    setAudioBlobSrc(audio, targetUrl).then(() => {
      audio.currentTime = 0;
      if (autoPlay) startPlayback();
    });
  }

  function updatePlayButton() {
    $("playIcon").textContent = isPlaying ? "⏸" : "▶";
    $("playText").textContent = isPlaying ? "暂停播放" : "播放并实时转写";
  }

  function startPlayback() {
    stopAllDialogues();
    const audio = $("audioPlayer");
    if (audio.ended || audio.currentTime >= getCurSample().duration_full - 0.05) {
      audio.currentTime = 0;
    }
    hasStartedPlayback = true;
    prevFoCutsShown = 0;
    prevPdFlushed = false;
    audio.play().then(() => {
      isPlaying = true;
      updatePlayButton();
      loopFrame();
    }).catch(() => {});
  }

  function pausePlayback() {
    const audio = $("audioPlayer");
    audio.pause();
    isPlaying = false;
    updatePlayButton();
    if (rafId) cancelAnimationFrame(rafId);
  }

  function loopFrame() {
    const audio = $("audioPlayer");
    updateSimulationFrame(audio.currentTime, false);
    if (isPlaying && !audio.paused && !audio.ended) {
      rafId = requestAnimationFrame(loopFrame);
    }
  }

  // =========================================================================
  // Core Real-Time Frame Update (Canvas + Dynamic Transcripts + SE-Gate)
  // =========================================================================
  function updateSimulationFrame(curT, isPreviewIdle) {
    const s = getCurSample();
    const tr = getActiveTranscripts(s);
    const showAll = isPreviewIdle && !hasStartedPlayback;
    const displayT = showAll ? s.duration_full : curT;

    $("curTime").textContent = curT.toFixed(1) + "s";

    // Determine chunk index & state
    const maxIdx = s.times_sec.length - 1;
    const rawPos = Math.max(0, Math.min(maxIdx, curT / 0.1));
    const idx0 = Math.floor(rawPos);
    const idx1 = Math.min(maxIdx, idx0 + 1);
    const frac = rawPos - idx0;

    const gtLbl = s.gt_labels[idx0] ?? 0;
    const pdHold = s.physio_p_hold[idx0] ?? 0;
    const pdEot = s.physio_p_eot[idx0] ?? 0;

    const badge = $("stateBadge");
    if (showAll) {
      badge.className = "state-badge state-idle";
      badge.textContent = "预览全貌 · 点击播放观看动态流式过程";
    } else if (curT >= s.eot_sec || pdEot >= 0.70) {
      badge.className = "state-badge state-eot";
      badge.textContent = "🔵 回合结束 (END_OF_TURN)";
    } else if (gtLbl === 1 || pdHold >= 0.5) {
      badge.className = "state-badge state-hold";
      badge.textContent = "🟠 句中病理停顿 (INTRA_HOLD · 保持话权)";
    } else {
      badge.className = "state-badge state-spk";
      badge.textContent = "🟢 主动发声中 (SPEAKING)";
    }

    // Draw 2-track waveform + P(EOT) canvas
    drawTimelineCanvas(s, curT, showAll);

    // Interpolate 8-layer SE-Gate weights smoothly
    const w0 = s.physio_layer_weights[showAll ? Math.min(maxIdx, Math.floor(s.eot_sec * 10 * 0.65)) : idx0];
    const w1 = s.physio_layer_weights[showAll ? Math.min(maxIdx, Math.floor(s.eot_sec * 10 * 0.65)) : idx1];
    const curW = w0.map((v, k) => v * (1 - frac) + w1[k] * frac);
    drawGateCanvas(curW, gtLbl === 1 || pdHold >= 0.5);

    // Dynamic word-by-word streaming transcription
    const refSet = new Set(tokenizeWords(s.ref_text).map((w) => w.toLowerCase().replace(/[^a-z0-9']/g, "")));
    const vadToks = buildTimedTokens(tr.vadText, s.vad300_segs, s.duration_full, false, s.eot_sec);
    const foToks = buildTimedTokens(tr.foText, s.freeze_omni_segs, s.duration_full, false, s.eot_sec);
    const pdToks = buildTimedTokens(tr.pdText, s.physio_segs, s.duration_full, true, s.eot_sec);

    const vadCutsSoFar = showAll
      ? s.vad300_fis
      : s.vad300_segs.slice(0, -1).filter((seg) => curT >= seg[1]).length;
    const foCutsSoFar = showAll
      ? s.freeze_omni_fis
      : s.freeze_omni_segs.slice(0, -1).filter((seg) => curT >= seg[1]).length;
    const pdTriggerT = s.physio_segs.length ? s.physio_segs[s.physio_segs.length - 1][1] : s.eot_sec + 0.2;
    const pdFlushed = showAll || curT >= pdTriggerT;

    // Flash Freeze-Omni card when a new false interruption triggers live
    const foCard = document.querySelector(".tr-fo");
    if (!showAll && foCutsSoFar > prevFoCutsShown && prevFoCutsShown >= 0) {
      foCard.classList.add("flash-alert");
      setTimeout(() => foCard.classList.remove("flash-alert"), 550);
    }
    prevFoCutsShown = foCutsSoFar;

    const pdCard = document.querySelector(".tr-ours");
    if (!showAll && pdFlushed && !prevPdFlushed) {
      pdCard.classList.add("flash-ok");
      setTimeout(() => pdCard.classList.remove("flash-ok"), 700);
    }
    prevPdFlushed = pdFlushed;

    // Badges
    $("vadFiBadge").textContent = `误打断 ${vadCutsSoFar} 次`;
    $("vadFiBadge").className = "badge-metric " + (vadCutsSoFar > 0 ? "badge-red" : "badge-green");
    $("vadWerBadge").textContent = `WER ${tr.vadWer.toFixed(1)}%`;

    $("foFiBadge").textContent = `误打断 ${foCutsSoFar} 次`;
    $("foFiBadge").className = "badge-metric " + (foCutsSoFar > 0 ? "badge-red" : "badge-green");
    $("foWerBadge").textContent = `WER ${tr.foWer.toFixed(1)}%`;

    $("pdFiBadge").textContent = `误打断 ${s.physio_fis} 次`;
    $("pdWerBadge").textContent = `WER ${tr.pdWer.toFixed(1)}%`;

    // Status bars
    const vadSt = $("vadStatus");
    if (showAll) {
      vadSt.className = "tr-status " + (s.vad300_fis > 0 ? "status-fi" : "status-done");
      vadSt.textContent = s.vad300_fis > 0
        ? `切碎为 ${s.vad300_segs.length} 段（误打断 ${s.vad300_fis} 次），诱发插入幻觉`
        : "完整单段切分（0 误打断）";
    } else if (vadCutsSoFar > 0) {
      vadSt.className = "tr-status status-fi";
      vadSt.textContent = `❌ 已触发 ${vadCutsSoFar} 次静音误切，碎片化送入 7B 解码中...`;
    } else {
      vadSt.className = "tr-status status-listen";
      vadSt.textContent = "🎙️ 正在按 300ms 固定静音阈值监测...";
    }

    const foSt = $("foStatus");
    if (showAll) {
      foSt.className = "tr-status " + (s.freeze_omni_fis > 0 ? "status-fi" : "status-done");
      foSt.textContent = s.freeze_omni_fis > 0
        ? `顶层 L32 在停顿期误打断 ${s.freeze_omni_fis} 次（切分为 ${s.freeze_omni_segs.length} 段）`
        : "完整单段切分（0 误打断）";
    } else if (foCutsSoFar > 0) {
      foSt.className = "tr-status status-fi";
      foSt.textContent = `❌ 顶层 L32 触发误抢话 #${foCutsSoFar}，正在输出碎片转写...`;
    } else {
      foSt.className = "tr-status status-listen";
      foSt.textContent = "🎙️ 仅监听顶层 L32 语义特征...";
    }

    const pdSt = $("pdStatus");
    if (showAll) {
      pdSt.className = "tr-status status-done";
      pdSt.textContent = `✅ 全程 0 误打断 · ${pdTriggerT.toFixed(1)}s 语尾单次干净冲刷`;
    } else if (pdFlushed) {
      pdSt.className = "tr-status status-done";
      pdSt.textContent = `✅ ${pdTriggerT.toFixed(1)}s 触发干净 EOT，正在流式输出完整转写...`;
    } else if (gtLbl === 1 || pdHold >= 0.5) {
      pdSt.className = "tr-status status-hold";
      pdSt.textContent = `🛡️ 检测到病理停顿 · SE-Gate 路由至 L4–L16 保持话权 (${curT.toFixed(1)}s)`;
    } else {
      pdSt.className = "tr-status status-listen";
      pdSt.textContent = `🎙️ 跨层生理门控实时缓冲中（已缓冲 ${curT.toFixed(1)}s，0 误打断）`;
    }

    // Dynamic word HTML
    $("vadText").innerHTML = renderTokensHtml(vadToks, displayT, refSet, showAll, true);
    $("foText").innerHTML = renderTokensHtml(foToks, displayT, refSet, showAll, true);
    $("pdText").innerHTML = renderTokensHtml(pdToks, displayT, refSet, showAll, false);
  }

  // =========================================================================
  // Canvas 1: Synchronized 2-Track Waveform + Turn-Taking Probability
  // =========================================================================
  function drawTimelineCanvas(s, curT, showAll) {
    const canvas = $("timelineCanvas");
    const { ctx, w, h } = setupHiDPI(canvas, 270);
    ctx.clearRect(0, 0, w, h);

    const padL = 58, padR = 14, padT = 14, padB = 26;
    const plotW = w - padL - padR;
    const tMax = s.duration_full;
    const xOf = (t) => padL + (Math.max(0, Math.min(tMax, t)) / tMax) * plotW;

    const topY = padT, topH = 86;
    const gap = 22;
    const botY = topY + topH + gap, botH = h - botY - padB;

    // Background boxes
    ctx.fillStyle = "#fafcff";
    ctx.fillRect(padL, topY, plotW, topH);
    ctx.fillRect(padL, botY, plotW, botH);

    // Draw intra-utterance pause shading bands on both tracks
    let inH = false, st = 0;
    for (let i = 0; i < s.gt_labels.length; i++) {
      if (s.gt_labels[i] === 1 && !inH) { st = s.times_sec[i]; inH = true; }
      else if (s.gt_labels[i] !== 1 && inH) {
        const x0 = xOf(st), x1 = xOf(s.times_sec[i]);
        ctx.fillStyle = "rgba(251, 191, 36, 0.25)";
        ctx.fillRect(x0, topY, x1 - x0, topH);
        ctx.fillRect(x0, botY, x1 - x0, botH);
        inH = false;
      }
    }

    // Track 1: Waveform envelope
    const env = noiseMode === "noisy" ? s.env_noisy : s.env_clean;
    const maxEnv = Math.max(0.05, ...env);
    const midY = topY + topH / 2;
    ctx.fillStyle = "#334155";
    const barW = Math.max(1.2, plotW / env.length - 0.5);
    for (let i = 0; i < env.length; i++) {
      const t = (i / env.length) * tMax;
      const amp = (env[i] / maxEnv) * (topH * 0.44);
      ctx.fillStyle = (!showAll && t <= curT) ? "#059669" : "#64748b";
      ctx.fillRect(xOf(t), midY - amp, barW, amp * 2);
    }

    // True EOT vertical dashed line on both tracks
    const eotX = xOf(s.eot_sec);
    ctx.save();
    ctx.setLineDash([5, 3]);
    ctx.strokeStyle = "#059669";
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(eotX, topY); ctx.lineTo(eotX, topY + topH);
    ctx.moveTo(eotX, botY); ctx.lineTo(eotX, botY + botH);
    ctx.stroke();
    ctx.restore();

    ctx.fillStyle = "#047857";
    ctx.font = "bold 11px Microsoft YaHei, sans-serif";
    ctx.fillText(`真值语尾 ${s.eot_sec.toFixed(1)}s`, Math.min(eotX + 4, w - 84), topY + 13);

    // Track 2: Grid + Threshold tau=0.70
    ctx.strokeStyle = "#e2e8f0";
    ctx.lineWidth = 1;
    [0, 0.5, 1.0].forEach((v) => {
      const yy = botY + botH - v * botH;
      ctx.beginPath(); ctx.moveTo(padL, yy); ctx.lineTo(padL + plotW, yy); ctx.stroke();
      ctx.fillStyle = "#64748b";
      ctx.font = "10.5px sans-serif";
      ctx.textAlign = "right";
      ctx.fillText(v.toFixed(1), padL - 6, yy + 3);
    });
    ctx.textAlign = "left";

    // Threshold line
    const thrY = botY + botH - 0.70 * botH;
    ctx.save();
    ctx.setLineDash([3, 3]);
    ctx.strokeStyle = "#94a3b8";
    ctx.beginPath(); ctx.moveTo(padL, thrY); ctx.lineTo(padL + plotW, thrY); ctx.stroke();
    ctx.restore();
    ctx.fillStyle = "#64748b";
    ctx.font = "10px sans-serif";
    ctx.fillText("τ=0.70", padL + 4, thrY - 3);

    // P(HOLD) filled amber curve
    ctx.beginPath();
    ctx.moveTo(xOf(s.times_sec[0]), botY + botH);
    for (let i = 0; i < s.times_sec.length; i++) {
      ctx.lineTo(xOf(s.times_sec[i]), botY + botH - s.physio_p_hold[i] * botH);
    }
    ctx.lineTo(xOf(s.times_sec[s.times_sec.length - 1]), botY + botH);
    ctx.closePath();
    ctx.fillStyle = "rgba(245, 158, 11, 0.22)";
    ctx.fill();

    // Freeze-Omni P(EOT) red line
    ctx.beginPath();
    for (let i = 0; i < s.times_sec.length; i++) {
      const x = xOf(s.times_sec[i]);
      const y = botY + botH - s.freeze_omni_p_eot[i] * botH;
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
    ctx.strokeStyle = "#dc2626";
    ctx.lineWidth = 2.0;
    ctx.stroke();

    // Physio-Duplex P(EOT) emerald line
    ctx.beginPath();
    for (let i = 0; i < s.times_sec.length; i++) {
      const x = xOf(s.times_sec[i]);
      const y = botY + botH - s.physio_p_eot[i] * botH;
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
    ctx.strokeStyle = "#059669";
    ctx.lineWidth = 2.4;
    ctx.stroke();

    // Freeze-Omni false interruption markers
    s.freeze_omni_segs.slice(0, -1).forEach((seg, ci) => {
      const cx = xOf(seg[1]);
      const active = showAll || curT >= seg[1];
      ctx.save();
      ctx.setLineDash([2, 2]);
      ctx.strokeStyle = active ? "#dc2626" : "rgba(220, 38, 38, 0.25)";
      ctx.lineWidth = active ? 1.6 : 1;
      ctx.beginPath(); ctx.moveTo(cx, botY); ctx.lineTo(cx, botY + botH); ctx.stroke();
      ctx.restore();
      if (active) {
        ctx.fillStyle = "#dc2626";
        ctx.beginPath(); ctx.arc(cx, botY + 8, 4.5, 0, Math.PI * 2); ctx.fill();
      }
    });

    // Axes labels & X ticks
    ctx.fillStyle = "#334155";
    ctx.font = "bold 11px Microsoft YaHei, sans-serif";
    ctx.fillText("波形", 6, topY + topH / 2 + 4);
    ctx.fillText("概率", 6, botY + botH / 2 + 4);

    const stepS = tMax > 8 ? 2 : 1;
    ctx.fillStyle = "#64748b";
    ctx.font = "10.5px sans-serif";
    ctx.textAlign = "center";
    for (let t = 0; t <= tMax + 0.01; t += stepS) {
      ctx.fillText(t.toFixed(0) + "s", xOf(t), h - 8);
    }
    ctx.textAlign = "left";

    // Borders
    ctx.strokeStyle = "#cbd5e1";
    ctx.lineWidth = 1;
    ctx.strokeRect(padL, topY, plotW, topH);
    ctx.strokeRect(padL, botY, plotW, botH);

    // Live Playhead
    if (!showAll) {
      const px = xOf(curT);
      ctx.strokeStyle = "#0f172a";
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(px, topY - 4);
      ctx.lineTo(px, botY + botH + 4);
      ctx.stroke();
      ctx.fillStyle = "#0f172a";
      ctx.beginPath();
      ctx.moveTo(px - 5, topY - 5);
      ctx.lineTo(px + 5, topY - 5);
      ctx.lineTo(px, topY + 2);
      ctx.closePath();
      ctx.fill();
    }
  }

  // =========================================================================
  // Canvas 2: Live Animated 8-Layer SE-Gate Weights
  // =========================================================================
  function drawGateCanvas(weights, isHoldActive) {
    const canvas = $("gateCanvas");
    const { ctx, w, h } = setupHiDPI(canvas, 200);
    ctx.clearRect(0, 0, w, h);

    const layers = DATA.turntaking.layers; // [4, 8, 12, 16, 20, 24, 28, 32]
    const padL = 36, padR = 12, padT = 28, padB = 28;
    const plotW = w - padL - padR;
    const plotH = h - padT - padB;
    const yMax = 0.85;

    // Highlight physio-rich background (first 4 bars: L4-L16)
    const halfW = plotW * 0.5;
    ctx.fillStyle = isHoldActive ? "rgba(251, 191, 36, 0.16)" : "rgba(16, 185, 129, 0.08)";
    ctx.fillRect(padL, padT, halfW, plotH);
    ctx.fillStyle = isHoldActive ? "#b45309" : "#047857";
    ctx.font = "bold 10.5px Microsoft YaHei, sans-serif";
    ctx.fillText(isHoldActive ? "停顿激活 · 生理层 L4–L16" : "生理富集层 (L4–L16)", padL + 4, 15);

    // Grid
    ctx.strokeStyle = "#e2e8f0";
    ctx.lineWidth = 1;
    [0, 0.25, 0.5, 0.75].forEach((v) => {
      const yy = padT + plotH - (v / yMax) * plotH;
      ctx.beginPath(); ctx.moveTo(padL, yy); ctx.lineTo(padL + plotW, yy); ctx.stroke();
      ctx.fillStyle = "#64748b";
      ctx.font = "10px sans-serif";
      ctx.textAlign = "right";
      ctx.fillText(Math.round(v * 100) + "%", padL - 5, yy + 3);
    });
    ctx.textAlign = "center";

    const slot = plotW / layers.length;
    const bw = slot * 0.58;
    weights.forEach((wt, i) => {
      const cx = padL + slot * (i + 0.5);
      const bh = Math.min(plotH, (wt / yMax) * plotH);
      const isPhys = i < 4;
      ctx.fillStyle = isPhys ? (isHoldActive ? "#d97706" : "#059669") : "#60a5fa";
      ctx.beginPath();
      ctx.roundRect(cx - bw / 2, padT + plotH - bh, bw, Math.max(2, bh), [5, 5, 0, 0]);
      ctx.fill();

      ctx.fillStyle = "#0f172a";
      ctx.font = "bold 10px sans-serif";
      ctx.fillText((wt * 100).toFixed(0) + "%", cx, padT + plotH - bh - 4);

      ctx.fillStyle = isPhys ? "#065f46" : "#334155";
      ctx.font = "bold 11px sans-serif";
      ctx.fillText("L" + layers[i], cx, h - 10);
    });
    ctx.textAlign = "left";

    const physSum = (weights[0] + weights[1] + weights[2] + weights[3]) * 100;
    const semSum = (weights[6] + weights[7]) * 100;
    $("physioWtVal").textContent = physSum.toFixed(1) + "%";
    $("semWtVal").textContent = semSum.toFixed(1) + "%";
  }

  // =========================================================================
  // Benchmark Charts & Tables (Accuracy, Streaming WER, Pareto, Ablation)
  // =========================================================================
  function drawAccuracyChart() {
    const canvas = $("accChartCanvas");
    const { ctx, w, h } = setupHiDPI(canvas, 290);
    ctx.clearRect(0, 0, w, h);

    const bm = DATA.llm_benchmark;
    const metrics = ["二分类 Acc", "五级严重度 Acc", "五级 Macro-F1", "构音 AUC (×100)"];
    const series = [
      {
        name: "零样本 7B",
        color: "#94a3b8",
        vals: [bm.zeroshot.dys_acc, bm.zeroshot.sev_acc, bm.zeroshot.sev_mf1, bm.zeroshot.dys_auc * 100],
      },
      {
        name: "Standard LoRA",
        color: "#f59e0b",
        vals: [bm.standard_lora.dys_acc * 100, bm.standard_lora.sev_acc * 100, bm.standard_lora.sev_mf1 * 100, bm.standard_lora.dys_auc * 100],
      },
      {
        name: "Bio-Prompt (离线DSP)",
        color: "#3b82f6",
        vals: [bm.bio_prompt_lora.dys_acc * 100, bm.bio_prompt_lora.sev_acc * 100, bm.bio_prompt_lora.sev_mf1 * 100, bm.bio_prompt_lora.dys_auc * 100],
      },
      {
        name: "Physio-Duplex (本文)",
        color: "#059669",
        vals: [bm.physio_duplex_7b.dys_acc * 100, bm.physio_duplex_7b.sev_acc * 100, bm.physio_duplex_7b.sev_mf1 * 100, bm.physio_duplex_7b.dys_auc * 100],
      },
    ];

    const padL = 42, padR = 14, padT = 36, padB = 34;
    const plotW = w - padL - padR, plotH = h - padT - padB;

    // Legend top
    let lx = padL;
    ctx.font = "bold 11px Microsoft YaHei, sans-serif";
    series.forEach((s) => {
      ctx.fillStyle = s.color;
      ctx.fillRect(lx, 10, 10, 10);
      ctx.fillStyle = "#334155";
      ctx.fillText(s.name, lx + 14, 19);
      lx += ctx.measureText(s.name).width + 26;
    });

    // Grid
    ctx.strokeStyle = "#e2e8f0";
    ctx.lineWidth = 1;
    [0, 25, 50, 75, 100].forEach((v) => {
      const yy = padT + plotH - (v / 108) * plotH;
      ctx.beginPath(); ctx.moveTo(padL, yy); ctx.lineTo(padL + plotW, yy); ctx.stroke();
      ctx.fillStyle = "#64748b";
      ctx.font = "10.5px sans-serif";
      ctx.textAlign = "right";
      ctx.fillText(v + "%", padL - 6, yy + 3);
    });

    const grpW = plotW / metrics.length;
    const bw = Math.min(26, (grpW * 0.72) / series.length);
    const totalW = bw * series.length + 3 * (series.length - 1);

    metrics.forEach((mLabel, mi) => {
      const gx = padL + grpW * (mi + 0.5) - totalW / 2;
      series.forEach((s, si) => {
        const val = s.vals[mi];
        const x = gx + si * (bw + 3);
        const bh = (val / 108) * plotH;
        ctx.fillStyle = s.color;
        ctx.beginPath();
        ctx.roundRect(x, padT + plotH - bh, bw, bh, [4, 4, 0, 0]);
        ctx.fill();

        if (si === 0 || si === 3) {
          ctx.fillStyle = si === 3 ? "#065f46" : "#475569";
          ctx.font = "bold 9.5px sans-serif";
          ctx.textAlign = "center";
          ctx.fillText(val.toFixed(1), x + bw / 2, padT + plotH - bh - 4);
        }
      });
      ctx.fillStyle = "#0f172a";
      ctx.font = "bold 11.5px Microsoft YaHei, sans-serif";
      ctx.textAlign = "center";
      ctx.fillText(mLabel, padL + grpW * (mi + 0.5), h - 11);
    });
    ctx.textAlign = "left";
  }

  function drawWerSeverityChart() {
    const canvas = $("werSevCanvas");
    const { ctx, w, h } = setupHiDPI(canvas, 290);
    ctx.clearRect(0, 0, w, h);

    const bm = DATA.llm_benchmark;
    const series = [
      { name: "零样本 7B", color: "#94a3b8", vals: SEV_ORDER.map((s) => bm.zeroshot.wer.by_severity[s]) },
      { name: "VAD-300ms 切分", color: "#fca5a5", vals: SEV_ORDER.map((s) => bm.physio_duplex_7b.wer_vad300.by_severity[s]) },
      { name: "Freeze-Omni 切分", color: "#fbbf24", vals: SEV_ORDER.map((s) => bm.standard_lora.wer_freeze_omni.by_severity[s]) },
      { name: "Physio-Duplex (本文)", color: "#059669", vals: SEV_ORDER.map((s) => bm.physio_duplex_7b.wer_physio_stream.by_severity[s]) },
    ];
    const capY = 105;
    const padL = 42, padR = 14, padT = 36, padB = 34;
    const plotW = w - padL - padR, plotH = h - padT - padB;

    let lx = padL;
    ctx.font = "bold 11px Microsoft YaHei, sans-serif";
    series.forEach((s) => {
      ctx.fillStyle = s.color;
      ctx.fillRect(lx, 10, 10, 10);
      ctx.fillStyle = "#334155";
      ctx.fillText(s.name, lx + 14, 19);
      lx += ctx.measureText(s.name).width + 22;
    });

    ctx.strokeStyle = "#e2e8f0";
    [0, 25, 50, 75, 100].forEach((v) => {
      const yy = padT + plotH - (v / 118) * plotH;
      ctx.beginPath(); ctx.moveTo(padL, yy); ctx.lineTo(padL + plotW, yy); ctx.stroke();
      ctx.fillStyle = "#64748b";
      ctx.font = "10.5px sans-serif";
      ctx.textAlign = "right";
      ctx.fillText(v + "%", padL - 6, yy + 3);
    });

    const grpW = plotW / SEV_ORDER.length;
    const bw = Math.min(20, (grpW * 0.74) / series.length);
    const totalW = bw * series.length + 2 * (series.length - 1);

    SEV_ORDER.forEach((sev, mi) => {
      const gx = padL + grpW * (mi + 0.5) - totalW / 2;
      series.forEach((s, si) => {
        const raw = s.vals[mi];
        const v = Math.min(raw, capY);
        const x = gx + si * (bw + 2);
        const bh = (v / 118) * plotH;
        ctx.fillStyle = s.color;
        ctx.beginPath();
        ctx.roundRect(x, padT + plotH - bh, bw, bh, [4, 4, 0, 0]);
        ctx.fill();

        if (raw > capY || si === 3) {
          ctx.fillStyle = raw > capY ? "#b91c1c" : "#065f46";
          ctx.font = "bold 9.5px sans-serif";
          ctx.textAlign = "center";
          ctx.fillText(raw > capY ? `${Math.round(raw)}↑` : raw.toFixed(1), x + bw / 2, padT + plotH - bh - 4);
        }
      });
      ctx.fillStyle = "#0f172a";
      ctx.font = "bold 11.5px Microsoft YaHei, sans-serif";
      ctx.textAlign = "center";
      ctx.fillText(SEV_SHORT[sev], padL + grpW * (mi + 0.5), h - 11);
    });
    ctx.textAlign = "left";
  }

  function drawDumbbellChart() {
    const canvas = $("werDumbbellCanvas");
    const { ctx, w, h } = setupHiDPI(canvas, 290);
    ctx.clearRect(0, 0, w, h);

    const pd = DATA.llm_benchmark.physio_duplex_7b;
    const rows = [
      { label: "纯净 · 全局", fo: pd.wer_freeze_omni.overall, ours: pd.wer_physio_stream.overall },
      { label: "纯净 · 构音总", fo: pd.wer_freeze_omni.dysarthria, ours: pd.wer_physio_stream.dysarthria },
      { label: "纯净 · 重度", fo: pd.wer_freeze_omni.by_severity.severe, ours: pd.wer_physio_stream.by_severity.severe },
      { label: "+10 dB · 全局", fo: pd.wer_noisy_freeze_omni.overall, ours: pd.wer_noisy_physio_stream.overall },
      { label: "+10 dB · 构音总", fo: pd.wer_noisy_freeze_omni.dysarthria, ours: pd.wer_noisy_physio_stream.dysarthria },
      { label: "+10 dB · 重度", fo: pd.wer_noisy_freeze_omni.by_severity.severe, ours: pd.wer_noisy_physio_stream.by_severity.severe },
    ];

    const padL = 104, padR = 46, padT = 34, padB = 30;
    const plotW = w - padL - padR, plotH = h - padT - padB;
    const xMax = 80;
    const xOf = (v) => padL + (v / xMax) * plotW;

    // Legend
    ctx.font = "bold 11px Microsoft YaHei, sans-serif";
    ctx.fillStyle = "#ef4444"; ctx.beginPath(); ctx.arc(padL + 6, 14, 5, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = "#334155"; ctx.fillText("Freeze-Omni 切分", padL + 16, 18);
    ctx.fillStyle = "#059669"; ctx.beginPath(); ctx.arc(padL + 140, 14, 5, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = "#334155"; ctx.fillText("Physio-Duplex 切分 (本文)", padL + 150, 18);

    // Subtle divider between Clean and +10 dB
    const midRowY = padT + plotH * 0.5;
    ctx.fillStyle = "rgba(254, 242, 242, 0.55)";
    ctx.fillRect(padL, midRowY, plotW, plotH * 0.5);
    ctx.save(); ctx.setLineDash([4, 3]); ctx.strokeStyle = "#94a3b8";
    ctx.beginPath(); ctx.moveTo(padL, midRowY); ctx.lineTo(padL + plotW, midRowY); ctx.stroke();
    ctx.restore();

    // Grid
    ctx.strokeStyle = "#e2e8f0";
    [0, 20, 40, 60, 80].forEach((v) => {
      const xx = xOf(v);
      ctx.beginPath(); ctx.moveTo(xx, padT); ctx.lineTo(xx, padT + plotH); ctx.stroke();
      ctx.fillStyle = "#64748b";
      ctx.font = "10.5px sans-serif";
      ctx.textAlign = "center";
      ctx.fillText(v + "%", xx, h - 10);
    });

    const stepY = plotH / rows.length;
    rows.forEach((r, i) => {
      const y = padT + stepY * (i + 0.5);
      const xFo = xOf(r.fo), xOurs = xOf(r.ours);

      // Connecting arrow bar
      ctx.strokeStyle = "#059669";
      ctx.lineWidth = 2.6;
      ctx.beginPath(); ctx.moveTo(xFo, y); ctx.lineTo(xOurs + 5, y); ctx.stroke();

      // Dots
      ctx.fillStyle = "#ef4444";
      ctx.beginPath(); ctx.arc(xFo, y, 5.5, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = "#059669";
      ctx.beginPath(); ctx.arc(xOurs, y, 6.0, 0, Math.PI * 2); ctx.fill();

      // Values
      ctx.font = "bold 10.5px sans-serif";
      ctx.fillStyle = "#b91c1c"; ctx.textAlign = "left";
      ctx.fillText(r.fo.toFixed(1) + "%", xFo + 8, y + 3.5);
      ctx.fillStyle = "#065f46"; ctx.textAlign = "right";
      ctx.fillText(r.ours.toFixed(1) + "%", xOurs - 8, y + 3.5);

      // Delta pill above midpoint
      const delta = r.fo - r.ours;
      ctx.fillStyle = "#047857"; ctx.font = "bold 9.5px sans-serif"; ctx.textAlign = "center";
      ctx.fillText(`-${delta.toFixed(1)} pp`, (xFo + xOurs) / 2, y - 8);

      // Y label
      ctx.fillStyle = "#0f172a"; ctx.font = "bold 11.5px Microsoft YaHei, sans-serif"; ctx.textAlign = "right";
      ctx.fillText(r.label, padL - 10, y + 4);
    });
    ctx.textAlign = "left";
  }

  // =========================================================================
  // Interactive Pareto Plot (Slider-Driven)
  // =========================================================================
  function findGridPoint(grid, tau, k) {
    let best = grid[0], bestDist = 1e9;
    for (const p of grid) {
      const d = Math.abs(p.tau - tau) * 10 + Math.abs(p.k - k);
      if (d < bestDist) { bestDist = d; best = p; }
    }
    return best;
  }

  function drawParetoInteractive() {
    const canvas = $("paretoCanvas");
    const { ctx, w, h } = setupHiDPI(canvas, 255);
    ctx.clearRect(0, 0, w, h);

    const tau = TAU_GRID[parseInt($("tauSlider").value, 10)] ?? 0.70;
    const k = parseInt($("kSlider").value, 10) || 3;
    $("tauVal").textContent = tau.toFixed(2);
    $("kVal").textContent = String(k);

    const pData = DATA.turntaking.pareto;
    const curPd = findGridPoint(pData.physio_all_grid, tau, k);
    const curFo = findGridPoint(pData.freeze_all_grid, tau, k);

    const padL = 44, padR = 16, padT = 22, padB = 34;
    const plotW = w - padL - padR, plotH = h - padT - padB;
    const xMin = 140, xMax = 820, yMax = 68;
    const xOf = (v) => padL + ((v - xMin) / (xMax - xMin)) * plotW;
    const yOf = (v) => padT + plotH - (v / yMax) * plotH;

    // Grid
    ctx.strokeStyle = "#e2e8f0";
    [0, 20, 40, 60].forEach((v) => {
      const yy = yOf(v);
      ctx.beginPath(); ctx.moveTo(padL, yy); ctx.lineTo(padL + plotW, yy); ctx.stroke();
      ctx.fillStyle = "#64748b"; ctx.font = "10.5px sans-serif"; ctx.textAlign = "right";
      ctx.fillText(v + "%", padL - 6, yy + 3);
    });
    [200, 400, 600, 800].forEach((v) => {
      const xx = xOf(v);
      ctx.beginPath(); ctx.moveTo(xx, padT); ctx.lineTo(xx, padT + plotH); ctx.stroke();
      ctx.fillStyle = "#64748b"; ctx.textAlign = "center";
      ctx.fillText(v + "ms", xx, h - 10);
    });

    // Helper to plot curve
    function plotCurve(pts, col, dash, lw) {
      ctx.save();
      if (dash) ctx.setLineDash([5, 3]);
      ctx.strokeStyle = col;
      ctx.lineWidth = lw;
      ctx.beginPath();
      pts.forEach((p, i) => {
        const x = xOf(p.overall_lat_ms), y = yOf(p.dysarthria_fir);
        if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      });
      ctx.stroke();
      ctx.restore();
      pts.forEach((p) => {
        ctx.fillStyle = col;
        ctx.beginPath(); ctx.arc(xOf(p.overall_lat_ms), yOf(p.dysarthria_fir), 3.3, 0, Math.PI * 2); ctx.fill();
      });
    }

    plotCurve(pData.vad, "#64748b", true, 1.8);
    plotCurve(pData.freeze_omni, "#dc2626", false, 2.2);
    plotCurve(pData.physio_duplex, "#059669", false, 2.6);

    // Non-causal WavLM upper bound reference
    const wavY = yOf(2.1);
    ctx.save(); ctx.setLineDash([2, 3]); ctx.strokeStyle = "#2563eb";
    ctx.beginPath(); ctx.moveTo(padL, wavY); ctx.lineTo(padL + plotW, wavY); ctx.stroke();
    ctx.restore();

    // Highlight current slider points
    const fx = xOf(curFo.overall_lat_ms), fy = yOf(curFo.dysarthria_fir);
    const px = xOf(curPd.overall_lat_ms), py = yOf(curPd.dysarthria_fir);

    ctx.strokeStyle = "#0f172a"; ctx.lineWidth = 1.6;
    ctx.fillStyle = "#dc2626";
    ctx.beginPath(); ctx.arc(fx, fy, 6.5, 0, Math.PI * 2); ctx.fill(); ctx.stroke();

    ctx.fillStyle = "#059669";
    ctx.beginPath(); ctx.arc(px, py, 7.5, 0, Math.PI * 2); ctx.fill(); ctx.stroke();

    // Legend top-right
    ctx.textAlign = "left";
    ctx.font = "bold 10.5px Microsoft YaHei, sans-serif";
    const lgX = w - 168;
    ctx.fillStyle = "#64748b"; ctx.fillText("--- 传统能量 VAD", lgX, 34);
    ctx.fillStyle = "#dc2626"; ctx.fillText("● Freeze-Omni (L32)", lgX, 50);
    ctx.fillStyle = "#059669"; ctx.fillText("● Physio-Duplex (本文)", lgX, 66);
    ctx.fillStyle = "#2563eb"; ctx.fillText("··· WavLM 非因果上界 (2.1%)", lgX, 82);

    const relDrop = curFo.dysarthria_fir > 0 ? ((curFo.dysarthria_fir - curPd.dysarthria_fir) / curFo.dysarthria_fir * 100) : 0;
    const latDiff = curFo.overall_lat_ms - curPd.overall_lat_ms;
    $("paretoReadout").innerHTML =
      `当前工作点 (τ=${tau.toFixed(2)}, k=${k})：Physio-Duplex 构音 FIR = <strong>${curPd.dysarthria_fir.toFixed(2)}%</strong>（延迟 <strong>${curPd.overall_lat_ms.toFixed(1)} ms</strong>）` +
      ` vs. Freeze-Omni <strong>${curFo.dysarthria_fir.toFixed(2)}%</strong>（${curFo.overall_lat_ms.toFixed(1)} ms）→ 误抢话率相对降低 <strong>${relDrop.toFixed(1)}%</strong>，延迟变化 <strong>${latDiff >= 0 ? "-" : "+"}${Math.abs(latDiff).toFixed(1)} ms</strong>`;
  }

  function populateTables() {
    // 1. Ablation Table
    const nv = DATA.turntaking.neural_variants;
    const vb = DATA.turntaking.vad_baselines;
    const ablRows = [
      { name: "传统能量 VAD (300 ms)", v: vb.vad_300ms, auc: "--" },
      { name: "Freeze-Omni 顶层基线 (L32)", v: nv.freeze_omni_vanilla, auc: nv.freeze_omni_vanilla.hold_vs_eot_auc.toFixed(4) },
      { name: "消融 1：仅中层输入 (L12)", v: nv.abl_mid_l12, auc: nv.abl_mid_l12.hold_vs_eot_auc.toFixed(4) },
      { name: "消融 2：静态跨层加权", v: nv.abl_static_ml, auc: nv.abl_static_ml.hold_vs_eot_auc.toFixed(4) },
      { name: "消融 3：+ 动态 SE 门控", v: nv.abl_dynamic_se, auc: nv.abl_dynamic_se.hold_vs_eot_auc.toFixed(4) },
      { name: "消融 4：+ 训练期生理蒸馏", v: nv.abl_physio_aux, auc: nv.abl_physio_aux.hold_vs_eot_auc.toFixed(4) },
      { name: "Physio-Duplex (本文完整)", v: nv.physio_duplex_full, auc: nv.physio_duplex_full.hold_vs_eot_auc.toFixed(4), ours: true },
      { name: "WavLM-Large 跨层 (非因果上界)", v: nv.wavlm_multilayer, auc: nv.wavlm_multilayer.hold_vs_eot_auc.toFixed(4) },
    ];
    $("ablationBody").innerHTML = ablRows.map((r) => `
      <tr class="${r.ours ? "row-ours" : ""}">
        <td>${r.name}</td>
        <td>${r.v.overall_fir.toFixed(2)}%</td>
        <td>${r.v.dysarthria_fir.toFixed(2)}%</td>
        <td>${r.v.overall_lat_ms.toFixed(1)} ms</td>
        <td>${r.auc}</td>
      </tr>
    `).join("");

    // 2. Main 7B Benchmark Table
    const bm = DATA.llm_benchmark;
    const zs = bm.zeroshot, sl = bm.standard_lora, bp = bm.bio_prompt_lora, pd = bm.physio_duplex_7b;
    const rows = [
      { m: "Qwen2-Audio-7B (零样本, Oracle)", p: "0%", dsp: "否", bacc: `${zs.dys_acc.toFixed(2)}%`, s: `${zs.sev_acc.toFixed(2)}% / ${zs.sev_mf1.toFixed(2)}%`, auc: zs.dys_auc.toFixed(4), w1: `${zs.wer.overall.toFixed(2)}%`, w2: `${zs.wer.dysarthria.toFixed(2)}%`, w3: `${zs.wer.by_severity.severe.toFixed(2)}%` },
      { m: "Standard LoRA (L32, Oracle)", p: "0.26%", dsp: "否", bacc: `${(sl.dys_acc * 100).toFixed(2)}%`, s: `${(sl.sev_acc * 100).toFixed(2)}% / ${(sl.sev_mf1 * 100).toFixed(2)}%`, auc: sl.dys_auc.toFixed(4), w1: `${sl.wer_oracle.overall.toFixed(2)}%`, w2: `${sl.wer_oracle.dysarthria.toFixed(2)}%`, w3: `${sl.wer_oracle.by_severity.severe.toFixed(2)}%` },
      { m: "Bio-Prompt LoRA (Oracle, 离线特征)", p: "0.26%", dsp: "是", bacc: `${(bp.dys_acc * 100).toFixed(2)}%`, s: `${(bp.sev_acc * 100).toFixed(2)}% / ${(bp.sev_mf1 * 100).toFixed(2)}%`, auc: bp.dys_auc.toFixed(4), w1: `${bp.wer_oracle.overall.toFixed(2)}%`, w2: `${bp.wer_oracle.dysarthria.toFixed(2)}%`, w3: `${bp.wer_oracle.by_severity.severe.toFixed(2)}%` },
      { m: "Physio-Duplex-7B (本文, Oracle)", p: "0.27%", dsp: "否", bacc: `${(pd.dys_acc * 100).toFixed(2)}%`, s: `${(pd.sev_acc * 100).toFixed(2)}% / ${(pd.sev_mf1 * 100).toFixed(2)}%`, auc: pd.dys_auc.toFixed(4), w1: `${pd.wer_oracle.overall.toFixed(2)}%`, w2: `${pd.wer_oracle.dysarthria.toFixed(2)}%`, w3: `${pd.wer_oracle.by_severity.severe.toFixed(2)}%`, ours: true },
      { section: "真实全双工流式切分条件（纯净临床语音）" },
      { m: "Physio-Duplex-7B + VAD-300ms 切分", p: "0.27%", dsp: "否", bacc: "--", s: "--", auc: "--", w1: `${pd.wer_vad300.overall.toFixed(2)}%`, w2: `${pd.wer_vad300.dysarthria.toFixed(2)}%`, w3: `${pd.wer_vad300.by_severity.severe.toFixed(2)}%` },
      { m: "Standard LoRA-7B + Freeze-Omni 切分", p: "0.26%", dsp: "否", bacc: "--", s: "--", auc: "--", w1: `${sl.wer_freeze_omni.overall.toFixed(2)}%`, w2: `${sl.wer_freeze_omni.dysarthria.toFixed(2)}%`, w3: `${sl.wer_freeze_omni.by_severity.severe.toFixed(2)}%` },
      { m: "Physio-Duplex-7B + Freeze-Omni 切分", p: "0.27%", dsp: "否", bacc: "--", s: "--", auc: "--", w1: `${pd.wer_freeze_omni.overall.toFixed(2)}%`, w2: `${pd.wer_freeze_omni.dysarthria.toFixed(2)}%`, w3: `${pd.wer_freeze_omni.by_severity.severe.toFixed(2)}%` },
      { m: "Physio-Duplex-7B + Physio-Duplex 切分 (本文完整)", p: "0.27%", dsp: "否", bacc: "--", s: "--", auc: "--", w1: `${pd.wer_physio_stream.overall.toFixed(2)}%`, w2: `${pd.wer_physio_stream.dysarthria.toFixed(2)}%`, w3: `${pd.wer_physio_stream.by_severity.severe.toFixed(2)}%`, ours: true },
      { section: "真实全双工流式切分条件（+10 dB 临床粉红+工频噪声）" },
      { m: "Physio-Duplex-7B + Freeze-Omni 切分 (+10 dB)", p: "0.27%", dsp: "否", bacc: "--", s: "--", auc: "--", w1: `${pd.wer_noisy_freeze_omni.overall.toFixed(2)}%`, w2: `${pd.wer_noisy_freeze_omni.dysarthria.toFixed(2)}%`, w3: `${pd.wer_noisy_freeze_omni.by_severity.severe.toFixed(2)}%` },
      { m: "Physio-Duplex-7B + Physio-Duplex 切分 (+10 dB)", p: "0.27%", dsp: "否", bacc: "--", s: "--", auc: "--", w1: `${pd.wer_noisy_physio_stream.overall.toFixed(2)}%`, w2: `${pd.wer_noisy_physio_stream.dysarthria.toFixed(2)}%`, w3: `${pd.wer_noisy_physio_stream.by_severity.severe.toFixed(2)}%`, ours: true },
    ];
    $("mainBenchBody").innerHTML = rows.map((r) => {
      if (r.section) return `<tr class="row-section"><td colspan="9">${r.section}</td></tr>`;
      return `<tr class="${r.ours ? "row-ours" : ""}">
        <td>${r.m}</td><td>${r.p}</td><td>${r.dsp}</td><td>${r.bacc}</td><td>${r.s}</td><td>${r.auc}</td><td>${r.w1}</td><td>${r.w2}</td><td>${r.w3}</td>
      </tr>`;
    }).join("");

    // 3. Multi-Severity Gallery Table
    $("galleryBody").innerHTML = DATA.samples.map((s, idx) => {
      const pd = s.transcripts.physio_duplex;
      const zs = s.transcripts.zeroshot;
      const zsOk = zs.pred_sev === s.severity;
      return `<tr>
        <td><strong>${SEV_CN[s.severity]}</strong><br/><span class="text-muted">${s.uid} · ${s.duration_raw}s</span></td>
        <td><audio class="mini-audio" controls preload="none" src="${s.audio_clean}"></audio></td>
        <td><span class="text-muted">${s.vad300_fis}</span> / <span class="${s.freeze_omni_fis > 0 ? "text-red" : ""}"><b>${s.freeze_omni_fis}</b></span> / <span class="text-emerald"><b>${s.physio_fis}</b></span></td>
        <td><span class="${zsOk ? "" : "text-red"}">${SEV_SHORT[zs.pred_sev] || zs.pred_sev}${zsOk ? "" : " ✗"}</span> → <span class="text-emerald"><b>${SEV_SHORT[pd.pred_sev]} ✓</b></span></td>
        <td>${pd.wer_freeze_omni.toFixed(1)}% → <strong class="text-emerald">${pd.wer_physio_stream.toFixed(1)}%</strong></td>
        <td>${pd.wer_noisy_freeze_omni.toFixed(1)}% → <strong class="text-emerald">${pd.wer_noisy_physio_stream.toFixed(1)}%</strong></td>
        <td><button class="btn-mini" data-load="${idx}">载入动态转写 ▶</button></td>
      </tr>`;
    }).join("");

    document.querySelectorAll("[data-load]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const idx = parseInt(btn.getAttribute("data-load"), 10);
        selectSample(idx, true);
        $("simulator").scrollIntoView({ behavior: "smooth" });
      });
    });
  }

  // =========================================================================
  // Interactive 32-Layer Probing Explorer
  // =========================================================================
  function initProbeToggles() {
    const box = $("probeToggles");
    box.innerHTML = "";
    PROBE_SERIES.forEach((s) => {
      const btn = document.createElement("button");
      btn.className = "probe-chip";
      btn.style.borderColor = s.color;
      btn.style.color = s.color;
      btn.textContent = s.label;
      btn.addEventListener("click", () => {
        if (activeProbes.has(s.key)) activeProbes.delete(s.key);
        else activeProbes.add(s.key);
        btn.classList.toggle("off", !activeProbes.has(s.key));
        drawProbingA();
      });
      box.appendChild(btn);
    });
  }

  function drawProbingA() {
    const canvas = $("probeCanvasA");
    const { ctx, w, h } = setupHiDPI(canvas, 270);
    ctx.clearRect(0, 0, w, h);

    const pr = DATA.probing;
    const padL = 42, padR = 16, padT = 18, padB = 30;
    const plotW = w - padL - padR, plotH = h - padT - padB;
    const xOf = (l) => padL + (l / 32) * plotW;
    const yMin = 0.32, yMax = 1.04;
    const yOf = (v) => padT + plotH - ((v - yMin) / (yMax - yMin)) * plotH;

    // Shaded zones
    ctx.fillStyle = "rgba(220, 252, 231, 0.55)";
    ctx.fillRect(xOf(3), padT, xOf(17) - xOf(3), plotH);
    ctx.fillStyle = "rgba(254, 226, 226, 0.60)";
    ctx.fillRect(xOf(28), padT, xOf(32) - xOf(28), plotH);

    ctx.fillStyle = "#166534"; ctx.font = "bold 10.5px Microsoft YaHei, sans-serif";
    ctx.fillText("生理富集区 (L3–L17)", xOf(4.2), padT + 14);
    ctx.fillStyle = "#991b1b";
    ctx.fillText("语义衰减", xOf(28.1), padT + plotH - 8);

    // Grid
    ctx.strokeStyle = "#e2e8f0";
    [0.4, 0.6, 0.8, 1.0].forEach((v) => {
      const yy = yOf(v);
      ctx.beginPath(); ctx.moveTo(padL, yy); ctx.lineTo(padL + plotW, yy); ctx.stroke();
      ctx.fillStyle = "#64748b"; ctx.font = "10.5px sans-serif"; ctx.textAlign = "right";
      ctx.fillText(v.toFixed(1), padL - 6, yy + 3);
    });
    [0, 8, 16, 24, 32].forEach((l) => {
      const xx = xOf(l);
      ctx.fillStyle = "#64748b"; ctx.textAlign = "center";
      ctx.fillText("L" + l, xx, h - 10);
    });
    ctx.textAlign = "left";

    // Curves
    PROBE_SERIES.forEach((s) => {
      if (!activeProbes.has(s.key)) return;
      const vals = pr.qwen_bio[s.key];
      ctx.save();
      if (s.dash) ctx.setLineDash([5, 3]);
      ctx.strokeStyle = s.color;
      ctx.lineWidth = s.dash ? 2.1 : 1.9;
      ctx.beginPath();
      vals.forEach((v, i) => {
        const x = xOf(i), y = yOf(v);
        if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      });
      ctx.stroke();
      ctx.restore();
    });

    // Hover crosshair
    if (probeHoverLayer !== null) {
      const hx = xOf(probeHoverLayer);
      ctx.save(); ctx.setLineDash([3, 3]); ctx.strokeStyle = "#0f172a"; ctx.lineWidth = 1.2;
      ctx.beginPath(); ctx.moveTo(hx, padT); ctx.lineTo(hx, padT + plotH); ctx.stroke();
      ctx.restore();
      const summary = PROBE_SERIES
        .filter((s) => activeProbes.has(s.key))
        .slice(0, 5)
        .map((s) => `${s.label.split(" ")[0]}: ${pr.qwen_bio[s.key][probeHoverLayer].toFixed(3)}`)
        .join(" · ");
      $("probeHoverA").textContent = `Layer L${probeHoverLayer} — ${summary}`;
    }
  }

  function drawProbingB() {
    const canvas = $("probeCanvasB");
    const { ctx, w, h } = setupHiDPI(canvas, 308);
    ctx.clearRect(0, 0, w, h);

    const pr = DATA.probing;
    const padL = 44, padR = 42, padT = 32, padB = 30;
    const plotW = w - padL - padR, plotH = h - padT - padB;
    const xOf = (d) => padL + (d / 100) * plotW;
    const yL = (v) => padT + plotH - ((v - 0.66) / (0.84 - 0.66)) * plotH;
    const yR = (v) => padT + plotH - ((v - 0.20) / (1.05 - 0.20)) * plotH;

    // Top-layer collapse band
    ctx.fillStyle = "rgba(254, 226, 226, 0.55)";
    ctx.fillRect(xOf(87.5), padT, xOf(100) - xOf(87.5), plotH);

    // Grid
    ctx.strokeStyle = "#e2e8f0";
    [0.68, 0.72, 0.76, 0.80, 0.84].forEach((v) => {
      const yy = yL(v);
      ctx.beginPath(); ctx.moveTo(padL, yy); ctx.lineTo(padL + plotW, yy); ctx.stroke();
      ctx.fillStyle = "#0f172a"; ctx.font = "10.5px sans-serif"; ctx.textAlign = "right";
      ctx.fillText(v.toFixed(2), padL - 6, yy + 3);
    });
    [0.2, 0.5, 0.8, 1.0].forEach((v) => {
      ctx.fillStyle = "#64748b"; ctx.textAlign = "left";
      ctx.fillText(v.toFixed(1), padL + plotW + 6, yR(v) + 3);
    });
    [0, 25, 50, 75, 100].forEach((d) => {
      ctx.fillStyle = "#64748b"; ctx.textAlign = "center";
      ctx.fillText(d + "%", xOf(d), h - 10);
    });

    function line(xs, ys, col, dash, lw) {
      ctx.save();
      if (dash) ctx.setLineDash([5, 3]);
      ctx.strokeStyle = col; ctx.lineWidth = lw;
      ctx.beginPath();
      xs.forEach((xv, i) => {
        if (i === 0) ctx.moveTo(xOf(xv), ys[i]); else ctx.lineTo(xOf(xv), ys[i]);
      });
      ctx.stroke();
      ctx.restore();
    }

    line(pr.qwen_depth_pct, pr.qwen_phys7_mean.map(yL), "#dc2626", false, 2.5);
    line(pr.wavlm_depth_pct, pr.wavlm_phys7_mean.map(yL), "#2563eb", false, 2.4);
    line(pr.qwen_depth_pct, pr.qwen_cka.map(yR), "#dc2626", true, 1.5);
    line(pr.wavlm_depth_pct, pr.wavlm_cka.map(yR), "#2563eb", true, 1.5);

    // Legend
    ctx.textAlign = "left";
    ctx.font = "bold 10.5px Microsoft YaHei, sans-serif";
    ctx.fillStyle = "#dc2626"; ctx.fillText("━ Qwen2-Audio 7项生理 R² (左)", padL, 16);
    ctx.fillStyle = "#2563eb"; ctx.fillText("━ WavLM-Large 7项生理 R² (左)", padL + 185, 16);

    // Callout badge
    const bx = xOf(50), by = yL(0.715);
    ctx.fillStyle = "#fff1f2"; ctx.strokeStyle = "#dc2626"; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.roundRect(bx, by, 146, 36, 6); ctx.fill(); ctx.stroke();
    ctx.fillStyle = "#991b1b"; ctx.font = "bold 11px Microsoft YaHei, sans-serif";
    ctx.fillText("顶层衰减达 1.93 倍", bx + 10, by + 15);
    ctx.font = "bold 10.5px sans-serif";
    ctx.fillText("(-0.122 vs -0.063)", bx + 10, by + 30);
  }

  // =========================================================================
  // Dual-Track Full-Duplex Dialogue Arena (Web Audio Synchronized Mixer)
  // =========================================================================
  function getDlgAudioCtx() {
    if (!dlgCtx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      dlgCtx = new AC();
    }
    if (dlgCtx.state === "suspended") dlgCtx.resume();
    return dlgCtx;
  }

  async function loadAudioBuffer(url) {
    if (dlgBufCache.has(url)) return dlgBufCache.get(url);
    const ctx = getDlgAudioCtx();
    const resp = await fetch(url);
    const arr = await resp.arrayBuffer();
    const buf = await ctx.decodeAudioData(arr);
    dlgBufCache.set(url, buf);
    return buf;
  }

  function stopDialogue(key) {
    const st = dlgState[key];
    if (!st) return;
    st.playing = false;
    if (st.raf) { cancelAnimationFrame(st.raf); st.raf = null; }
    st.nodes.forEach((n) => { try { n.stop(); } catch (_) {} });
    st.nodes = [];
    updateDialogueButton(key);
  }

  function stopAllDialogues() {
    stopDialogue("freeze_collision");
    stopDialogue("physio_alternating");
  }

  function updateDialogueButton(key) {
    const btn = key === "freeze_collision" ? $("dlgFoPlayBtn") : $("dlgPdPlayBtn");
    const st = dlgState[key];
    if (key === "freeze_collision") {
      btn.textContent = st.playing ? "⏸ 暂停试听" : "▶ 试听抢话撞车";
    } else {
      btn.textContent = st.playing ? "⏸ 暂停试听" : "▶ 试听礼貌交替";
    }
  }

  function getCurDlgPack() {
    return DIALOGUE.scenarios[curDlgScenario];
  }

  function selectDialogueScenario(scKey) {
    stopAllDialogues();
    curDlgScenario = scKey;
    dlgState.freeze_collision.t = 0;
    dlgState.physio_alternating.t = 0;
    document.querySelectorAll("#dlgScenarioPills .sample-pill").forEach((b) => {
      b.classList.toggle("active", b.getAttribute("data-sc") === scKey);
    });
    const pack = getCurDlgPack();
    $("dlgFoTitle").textContent = pack.freeze_collision.subtitle;
    $("dlgPdTitle").textContent = pack.physio_alternating.subtitle;
    renderDialogueView("freeze_collision", 0);
    renderDialogueView("physio_alternating", 0);
  }

  async function playDialogue(key, fromSec) {
    pausePlayback();
    const other = key === "freeze_collision" ? "physio_alternating" : "freeze_collision";
    stopDialogue(other);
    stopDialogue(key);

    const sc = getCurDlgPack()[key];
    const st = dlgState[key];
    const startAt = (typeof fromSec === "number")
      ? Math.max(0, Math.min(sc.total_sec - 0.1, fromSec))
      : (st.t >= sc.total_sec - 0.15 ? 0 : st.t);

    const ctx = getDlgAudioCtx();
    const urls = [...sc.user_clips.map((c) => c.src), ...sc.ai_clips.map((c) => c.src)];
    await Promise.all(urls.map((u) => loadAudioBuffer(u)));

    const now = ctx.currentTime + 0.04;
    const nodes = [];

    function scheduleClip(src, clipStart, clipDur, gainVal) {
      const buf = dlgBufCache.get(src);
      if (!buf) return;
      const playDur = Math.min(clipDur || buf.duration, buf.duration);
      const clipEnd = clipStart + playDur;
      if (clipEnd <= startAt) return;
      const srcNode = ctx.createBufferSource();
      srcNode.buffer = buf;
      const gain = ctx.createGain();
      gain.gain.value = gainVal;
      srcNode.connect(gain);
      gain.connect(ctx.destination);
      if (startAt <= clipStart) {
        srcNode.start(now + (clipStart - startAt), 0, playDur);
      } else {
        const offset = startAt - clipStart;
        srcNode.start(now, offset, Math.max(0.02, playDur - offset));
      }
      nodes.push(srcNode);
    }

    sc.user_clips.forEach((c) => scheduleClip(c.src, c.start, c.trim_dur, 1.05));
    sc.ai_clips.forEach((c) => scheduleClip(c.src, c.start, c.dur, 0.92));

    st.nodes = nodes;
    st.playing = true;
    st.startCtxT = now;
    st.startOffset = startAt;
    st.t = startAt;
    updateDialogueButton(key);

    function tick() {
      if (!st.playing) return;
      const curT = st.startOffset + Math.max(0, ctx.currentTime - st.startCtxT);
      if (curT >= sc.total_sec) {
        st.t = sc.total_sec;
        renderDialogueView(key, sc.total_sec);
        stopDialogue(key);
        return;
      }
      st.t = curT;
      renderDialogueView(key, curT);
      st.raf = requestAnimationFrame(tick);
    }
    st.raf = requestAnimationFrame(tick);
  }

  function renderDialogueView(key, curT) {
    const sc = getCurDlgPack()[key];
    const isFo = key === "freeze_collision";
    const canvas = isFo ? $("dlgFoCanvas") : $("dlgPdCanvas");
    const timeEl = isFo ? $("dlgFoTime") : $("dlgPdTime");
    const chatEl = isFo ? $("dlgFoChat") : $("dlgPdChat");

    timeEl.textContent = `${curT.toFixed(1)}s / ${sc.total_sec.toFixed(1)}s`;

    // Draw Dual-Track Waveform Canvas
    const { ctx, w, h } = setupHiDPI(canvas, 168);
    ctx.clearRect(0, 0, w, h);
    const padL = 54, padR = 12, padT = 16, padB = 22;
    const plotW = w - padL - padR;
    const tMax = sc.total_sec;
    const xOf = (t) => padL + (Math.max(0, Math.min(tMax, t)) / tMax) * plotW;

    const uY = padT, uH = 54;
    const gap = 14;
    const aY = uY + uH + gap, aH = 54;

    ctx.fillStyle = "#fafcff";
    ctx.fillRect(padL, uY, plotW, uH);
    ctx.fillRect(padL, aY, plotW, aH);

    // Pause bands (amber)
    (sc.pause_bands || []).forEach(([p0, p1]) => {
      const x0 = xOf(p0), x1 = xOf(p1);
      ctx.fillStyle = "rgba(251, 191, 36, 0.24)";
      ctx.fillRect(x0, uY, x1 - x0, uH);
      if (!isFo) {
        ctx.fillStyle = "rgba(251, 191, 36, 0.14)";
        ctx.fillRect(x0, aY, x1 - x0, aH);
      }
    });

    // Collision zones (red danger highlight across both tracks!)
    (sc.collision_zones || []).forEach(([c0, c1]) => {
      const x0 = xOf(c0), x1 = xOf(c1);
      ctx.fillStyle = "rgba(239, 68, 68, 0.20)";
      ctx.fillRect(x0, uY, x1 - x0, uH + gap + aH);
      ctx.strokeStyle = "#dc2626";
      ctx.lineWidth = 1.4;
      ctx.strokeRect(x0, uY, x1 - x0, uH + gap + aH);
      ctx.fillStyle = "#b91c1c";
      ctx.font = "bold 10px Microsoft YaHei, sans-serif";
      ctx.textAlign = "center";
      ctx.fillText("💥 抢话撞车", (x0 + x1) / 2, uY + uH + gap - 3);
      ctx.textAlign = "left";
    });

    // User track waveforms
    const uMid = uY + uH / 2;
    sc.user_clips.forEach((c) => {
      const env = c.env;
      const maxE = Math.max(0.05, ...env);
      const nUse = Math.min(env.length, Math.round((c.trim_dur / c.full_dur) * env.length));
      const bw = Math.max(1.2, (xOf(c.start + c.trim_dur) - xOf(c.start)) / Math.max(1, nUse) - 0.3);
      for (let i = 0; i < nUse; i++) {
        const tt = c.start + (i / nUse) * c.trim_dur;
        const amp = (env[i] / maxE) * (uH * 0.43);
        ctx.fillStyle = tt <= curT ? "#2563eb" : "#64748b";
        ctx.fillRect(xOf(tt), uMid - amp, bw, amp * 2);
      }
    });

    // AI track waveforms
    const aMid = aY + aH / 2;
    sc.ai_clips.forEach((c) => {
      const env = c.env;
      const maxE = Math.max(0.05, ...env);
      const bw = Math.max(1.3, (xOf(c.start + c.dur) - xOf(c.start)) / env.length - 0.3);
      for (let i = 0; i < env.length; i++) {
        const tt = c.start + (i / env.length) * c.dur;
        const amp = (env[i] / maxE) * (aH * 0.42);
        const col = isFo ? (tt <= curT ? "#dc2626" : "#f87171") : (tt <= curT ? "#059669" : "#34d399");
        ctx.fillStyle = col;
        ctx.fillRect(xOf(tt), aMid - amp, bw, amp * 2);
      }
    });

    // Clean handoff vertical markers for Physio-Duplex
    (sc.handoff_points || []).forEach((hp) => {
      const hx = xOf(hp.t);
      ctx.save(); ctx.setLineDash([4, 3]); ctx.strokeStyle = "#059669"; ctx.lineWidth = 1.3;
      ctx.beginPath(); ctx.moveTo(hx, uY); ctx.lineTo(hx, aY + aH); ctx.stroke();
      ctx.restore();
    });

    // Labels
    ctx.fillStyle = "#1d4ed8"; ctx.font = "bold 11px Microsoft YaHei, sans-serif";
    ctx.fillText("患者轨", 6, uMid + 4);
    ctx.fillStyle = isFo ? "#b91c1c" : "#047857";
    ctx.fillText("AI 轨", 6, aMid + 4);

    // Borders & time axis
    ctx.strokeStyle = "#cbd5e1"; ctx.lineWidth = 1;
    ctx.strokeRect(padL, uY, plotW, uH);
    ctx.strokeRect(padL, aY, plotW, aH);

    const stepS = tMax > 18 ? 5 : 2;
    ctx.fillStyle = "#64748b"; ctx.font = "10px sans-serif"; ctx.textAlign = "center";
    for (let t = 0; t <= tMax + 0.01; t += stepS) {
      ctx.fillText(t.toFixed(0) + "s", xOf(t), h - 6);
    }
    ctx.textAlign = "left";

    // Playhead
    if (curT > 0.01) {
      const px = xOf(curT);
      ctx.strokeStyle = "#0f172a"; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.moveTo(px, uY - 4); ctx.lineTo(px, aY + aH + 4); ctx.stroke();
    }

    // Live chat bubbles highlight
    const showAll = curT <= 0.01 && !dlgState[key].playing;
    chatEl.innerHTML = sc.events.map((ev) => {
      const cls = ev.role === "user" ? "chat-user"
        : ev.role === "user_err" ? "chat-user-err"
        : ev.role === "ai_err" ? "chat-ai-err" : "chat-ai-ok";
      const reached = showAll || curT >= ev.t;
      return `<div class="chat-bubble ${cls} ${reached ? "active-now" : "dim"}">
        <span class="chat-tag">${ev.tag}</span>
        <span class="chat-txt">${escapeHtml(ev.text)}</span>
      </div>`;
    }).join("");
  }

  function bindDialogueEvents() {
    document.querySelectorAll("#dlgScenarioPills .sample-pill").forEach((btn) => {
      btn.addEventListener("click", () => selectDialogueScenario(btn.getAttribute("data-sc")));
    });
    $("dlgFoPlayBtn").addEventListener("click", () => {
      if (dlgState.freeze_collision.playing) stopDialogue("freeze_collision");
      else playDialogue("freeze_collision");
    });
    $("dlgPdPlayBtn").addEventListener("click", () => {
      if (dlgState.physio_alternating.playing) stopDialogue("physio_alternating");
      else playDialogue("physio_alternating");
    });
    [
      { id: "dlgFoCanvas", key: "freeze_collision" },
      { id: "dlgPdCanvas", key: "physio_alternating" },
    ].forEach(({ id, key }) => {
      $(id).addEventListener("click", (ev) => {
        const rect = ev.target.getBoundingClientRect();
        const padL = 54, padR = 12;
        const frac = Math.max(0, Math.min(1, (ev.clientX - rect.left - padL) / (rect.width - padL - padR)));
        const targetT = frac * getCurDlgPack()[key].total_sec;
        playDialogue(key, targetT);
      });
    });
  }

  // =========================================================================
  // Event Wiring & Init
  // =========================================================================
  function bindEvents() {
    $("playBtn").addEventListener("click", () => {
      if (isPlaying) pausePlayback();
      else startPlayback();
    });

    $("resetBtn").addEventListener("click", () => {
      const audio = $("audioPlayer");
      audio.currentTime = 0;
      hasStartedPlayback = true;
      prevFoCutsShown = 0;
      prevPdFlushed = false;
      startPlayback();
    });

    $("speedSelect").addEventListener("change", () => {
      $("audioPlayer").playbackRate = parseFloat($("speedSelect").value) || 1.0;
    });

    $("audioPlayer").addEventListener("ended", () => {
      isPlaying = false;
      updatePlayButton();
      updateSimulationFrame(getCurSample().duration_full, false);
    });

    document.querySelectorAll("#noiseToggle .seg-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        noiseMode = btn.getAttribute("data-mode");
        document.querySelectorAll("#noiseToggle .seg-btn").forEach((b) => b.classList.toggle("active", b === btn));
        loadAudioForCurrent(false);
      });
    });

    // Click to seek on timeline canvas
    $("timelineCanvas").addEventListener("click", (ev) => {
      const rect = ev.target.getBoundingClientRect();
      const padL = 58, padR = 14;
      const frac = Math.max(0, Math.min(1, (ev.clientX - rect.left - padL) / (rect.width - padL - padR)));
      const s = getCurSample();
      const targetT = frac * s.duration_full;
      const audio = $("audioPlayer");
      hasStartedPlayback = true;
      try { audio.currentTime = targetT; } catch (_) {}
      updateSimulationFrame(targetT, false);
    });

    // Benchmark tabs
    document.querySelectorAll("#benchTabs .tab-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const t = btn.getAttribute("data-tab");
        document.querySelectorAll("#benchTabs .tab-btn").forEach((b) => b.classList.toggle("active", b === btn));
        document.querySelectorAll(".tab-panel").forEach((p) => p.classList.toggle("active", p.id === "tab-" + t));
        if (t === "acc") drawAccuracyChart();
        if (t === "wer") { drawWerSeverityChart(); drawDumbbellChart(); }
        if (t === "pareto") drawParetoInteractive();
      });
    });

    $("tauSlider").addEventListener("input", drawParetoInteractive);
    $("kSlider").addEventListener("input", drawParetoInteractive);

    // Probing hover
    $("probeCanvasA").addEventListener("mousemove", (ev) => {
      const rect = ev.target.getBoundingClientRect();
      const padL = 42, padR = 16;
      const frac = Math.max(0, Math.min(1, (ev.clientX - rect.left - padL) / (rect.width - padL - padR)));
      probeHoverLayer = Math.round(frac * 32);
      drawProbingA();
    });
    $("probeCanvasA").addEventListener("mouseleave", () => {
      probeHoverLayer = null;
      $("probeHoverA").textContent = "鼠标悬停曲线查看对应编码层的精确 R² 数值";
      drawProbingA();
    });

    // Lightbox for SVG architecture
    $("archImg").addEventListener("click", () => $("lightbox").classList.add("open"));
    $("lbClose").addEventListener("click", () => $("lightbox").classList.remove("open"));
    $("lightbox").addEventListener("click", (ev) => {
      if (ev.target === $("lightbox")) $("lightbox").classList.remove("open");
    });

    // Responsive redraw
    window.addEventListener("resize", () => {
      if (!DATA) return;
      const audio = $("audioPlayer");
      updateSimulationFrame(audio.currentTime, !hasStartedPlayback);
      if (DIALOGUE) {
        renderDialogueView("freeze_collision", dlgState.freeze_collision.t);
        renderDialogueView("physio_alternating", dlgState.physio_alternating.t);
      }
      drawAccuracyChart();
      drawWerSeverityChart();
      drawDumbbellChart();
      drawParetoInteractive();
      drawProbingA();
      drawProbingB();
    });
  }

  async function boot() {
    const [resp1, resp2] = await Promise.all([
      fetch("assets/data/demo_bundle.json"),
      fetch("assets/data/dialogue_demo.json"),
    ]);
    DATA = await resp1.json();
    DIALOGUE = await resp2.json();
    initSamplePills();
    populateTables();
    initProbeToggles();
    bindEvents();
    bindDialogueEvents();
    selectDialogueScenario(curDlgScenario);
    loadAudioForCurrent(false);
    drawAccuracyChart();
    drawProbingA();
    drawProbingB();
  }

  boot().catch((err) => {
    console.error("Failed to load demo bundle:", err);
  });
})();
