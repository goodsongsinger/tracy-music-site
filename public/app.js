const FALLBACK_AVATAR = "./assets/photos/tracy_avatar.jpg";

const SVG_PLAY_MAIN = `<svg viewBox="0 0 24 24" width="22" height="22" fill="currentColor"><path d="M8 5.5v13l11-6.5z"/></svg>`;
const SVG_PAUSE_MAIN = `<svg viewBox="0 0 24 24" width="22" height="22" fill="currentColor"><rect x="6.5" y="5.5" width="3.8" height="13"/><rect x="13.7" y="5.5" width="3.8" height="13"/></svg>`;
const SVG_PLAY_SM = `<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M8 5.5v13l11-6.5z"/></svg>`;
const SVG_PAUSE_SM = `<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><rect x="6.5" y="5.5" width="3.8" height="13"/><rect x="13.7" y="5.5" width="3.8" height="13"/></svg>`;

const APP_CHART_STORAGE_KEY = "tracy_custom_app_charts_v1";

const state = {
  artist: null,
  works: [],
  charts: null,
  playableWorks: [],
  currentIndex: -1,
  playMode: "shuffle", // order | loop | shuffle
  pendingAutoPlay: false,
  vizMode: "aurora", // aurora | spectrum | pulse
  sceneMode: "twilight", // twilight | shore
  featuredFilter: "all",
  activeChartKey: "by_hot",
  catalogPageSize: 40,
  catalogShown: 40,
  palette: {
    c1: [224, 159, 90],
    c2: [107, 140, 174],
    c3: [201, 100, 115],
  },
  targetPalette: {
    c1: [224, 159, 90],
    c2: [107, 140, 174],
    c3: [201, 100, 115],
  },
};

const audioEngine = {
  ctx: null,
  analyser: null,
  gain: null,
  freqData: null,
  timeData: null,
  initialized: false,
  bass: 0,
  mid: 0,
  treble: 0,
};

const el = (id) => document.getElementById(id);

const isLocalHost =
  window.location.hostname === "127.0.0.1" || window.location.hostname === "localhost";

function audioSrc(item) {
  if (!item) return "";
  if (isLocalHost && item.local_audio) return `./${item.local_audio}`;
  if (item.audio_url) return item.audio_url;
  if (item.local_audio) return `./${item.local_audio}`;
  return "";
}

function coverSrc(item) {
  if (isLocalHost && item?.local_cover) return `./${item.local_cover}`;
  return item?.pack_cover_url || item?.local_cover || item?.cover_url || state.artist?.local_avatar || FALLBACK_AVATAR;
}

function isPlayableWork(item) {
  return item?.status === "playable" && Boolean(audioSrc(item));
}

function escapeHtml(str) {
  return String(str ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function formatTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) return "00:00";
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

function formatNum(n) {
  return Number(n || 0).toLocaleString("zh-CN");
}

function setImgWithFallback(imgEl, src) {
  if (!imgEl) return;
  imgEl.referrerPolicy = "no-referrer";
  imgEl.src = src || FALLBACK_AVATAR;
  imgEl.onerror = () => {
    if (!imgEl.src.endsWith("tracy_avatar.jpg")) imgEl.src = FALLBACK_AVATAR;
  };
}

function rgbStr(arr, alpha = 1) {
  return `rgba(${Math.round(arr[0])}, ${Math.round(arr[1])}, ${Math.round(arr[2])}, ${alpha})`;
}

function extractPaletteFromImage(src) {
  const img = new Image();
  img.crossOrigin = "anonymous";
  img.onload = () => {
    try {
      const c = document.createElement("canvas");
      c.width = 24;
      c.height = 24;
      const ctx = c.getContext("2d");
      ctx.drawImage(img, 0, 0, 24, 24);
      const data = ctx.getImageData(0, 0, 24, 24).data;

      const buckets = [];
      for (let i = 0; i < data.length; i += 4) {
        const r = data[i];
        const g = data[i + 1];
        const b = data[i + 2];
        const max = Math.max(r, g, b);
        const min = Math.min(r, g, b);
        const lum = (max + min) / 2;
        const sat = max === min ? 0 : (max - min) / (255 - Math.abs(max + min - 255) || 1);
        if (lum > 30 && lum < 230) {
          buckets.push({ r, g, b, score: sat * 2.4 + (1 - Math.abs(lum - 135) / 135) });
        }
      }
      buckets.sort((a, b) => b.score - a.score);
      if (buckets.length >= 6) {
        const liftTone = (p) => {
          const avg = (p.r + p.g + p.b) / 3;
          const mult = avg < 110 ? 135 / Math.max(40, avg) : 1;
          return [
            Math.min(242, Math.max(70, p.r * mult)),
            Math.min(242, Math.max(70, p.g * mult)),
            Math.min(242, Math.max(70, p.b * mult)),
          ];
        };
        state.targetPalette = {
          c1: liftTone(buckets[0]),
          c2: liftTone(buckets[Math.floor(buckets.length * 0.25)]),
          c3: liftTone(buckets[Math.floor(buckets.length * 0.52)]),
        };
      }
    } catch {
      // ignore CORS tainting
    }
  };
  img.src = src;
}

function ensureAudioGraph() {
  if (audioEngine.initialized) {
    if (audioEngine.ctx?.state === "suspended") {
      audioEngine.ctx.resume().catch(() => {});
    }
    return;
  }
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) return;

  try {
    const audioEl = el("audioEl");
    const ctx = new AudioCtx();
    const source = ctx.createMediaElementSource(audioEl);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 256;
    analyser.smoothingTimeConstant = 0.82;

    const gain = ctx.createGain();
    const vol = Number(el("stageVolumeSlider")?.value ?? 0.9);
    gain.gain.value = vol;
    audioEl.volume = 1;

    source.connect(analyser);
    analyser.connect(gain);
    gain.connect(ctx.destination);

    audioEngine.ctx = ctx;
    audioEngine.analyser = analyser;
    audioEngine.gain = gain;
    audioEngine.freqData = new Uint8Array(analyser.frequencyBinCount);
    audioEngine.timeData = new Uint8Array(analyser.frequencyBinCount);
    audioEngine.initialized = true;
  } catch (err) {
    console.warn("Web Audio analyser unavailable:", err);
  }
}

function startVisualLoop() {
  const bgCanvas = el("fluidBgCanvas");
  const bgCtx = bgCanvas.getContext("2d");

  const radCanvas = el("radialVizCanvas");
  const radCtx = radCanvas.getContext("2d");

  const waveCanvas = el("waveVizCanvas");
  const waveCtx = waveCanvas.getContext("2d");

  let phase = 0;

  function resizeCanvases() {
    const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    bgCanvas.width = Math.floor(window.innerWidth * dpr * 0.45);
    bgCanvas.height = Math.floor(window.innerHeight * dpr * 0.45);
    const waveRect = waveCanvas.getBoundingClientRect();
    if (waveRect.width > 0) {
      waveCanvas.width = Math.floor(waveRect.width * dpr);
      waveCanvas.height = Math.floor(waveRect.height * dpr);
    }
  }
  resizeCanvases();
  window.addEventListener("resize", resizeCanvases);

  function lerpPalette() {
    const t = 0.04;
    ["c1", "c2", "c3"].forEach((k) => {
      for (let i = 0; i < 3; i++) {
        state.palette[k][i] += (state.targetPalette[k][i] - state.palette[k][i]) * t;
      }
    });
    document.documentElement.style.setProperty("--accent-1", rgbStr(state.palette.c1));
    document.documentElement.style.setProperty("--accent-2", rgbStr(state.palette.c2));
    document.documentElement.style.setProperty("--accent-3", rgbStr(state.palette.c3));
  }

  function sampleAudio() {
    const audioEl = el("audioEl");
    const isPlaying = Boolean(audioEl.src) && !audioEl.paused;

    if (isPlaying && audioEngine.initialized && audioEngine.analyser) {
      audioEngine.analyser.getByteFrequencyData(audioEngine.freqData);
      audioEngine.analyser.getByteTimeDomainData(audioEngine.timeData);

      const f = audioEngine.freqData;
      const avgRange = (start, end) => {
        let sum = 0;
        const count = Math.max(1, end - start);
        for (let i = start; i < end && i < f.length; i++) sum += f[i];
        return sum / count / 255;
      };

      const rawBass = avgRange(0, 7);
      const rawMid = avgRange(7, 34);
      const rawTreble = avgRange(34, 72);

      audioEngine.bass += (rawBass - audioEngine.bass) * 0.28;
      audioEngine.mid += (rawMid - audioEngine.mid) * 0.24;
      audioEngine.treble += (rawTreble - audioEngine.treble) * 0.24;
    } else if (isPlaying) {
      audioEngine.bass = 0.22 + 0.1 * Math.sin(phase * 2.2);
      audioEngine.mid = 0.24 + 0.08 * Math.cos(phase * 3.0);
      audioEngine.treble = 0.14;
    } else {
      audioEngine.bass *= 0.9;
      audioEngine.mid *= 0.9;
      audioEngine.treble *= 0.9;
    }

    const scale = 1 + audioEngine.bass * 0.045;
    document.documentElement.style.setProperty("--beat-scale", scale.toFixed(4));
    document.documentElement.style.setProperty("--bass-energy", audioEngine.bass.toFixed(4));

    const badge = el("audioEnergyBadge");
    const readout = el("waveFreqReadout");
    if (badge) {
      if (!isPlaying) {
        badge.textContent = "SIGNAL IDLE";
      } else {
        const energyPct = Math.min(99, Math.round((audioEngine.bass * 0.5 + audioEngine.mid * 0.5) * 145));
        badge.textContent = `SIGNAL LIVE · ${energyPct}%`;
      }
    }
    if (readout) {
      const b = String(Math.round(audioEngine.bass * 99)).padStart(2, "0");
      const m = String(Math.round(audioEngine.mid * 99)).padStart(2, "0");
      const tr = String(Math.round(audioEngine.treble * 99)).padStart(2, "0");
      readout.textContent = isPlaying ? `BASS ${b} · VOCAL ${m} · AIR ${tr}` : "BASS 00 · VOCAL 00 · AIR 00";
    }
    return isPlaying;
  }

  function drawFluidStage(isPlaying) {
    const w = bgCanvas.width;
    const h = bgCanvas.height;
    bgCtx.clearRect(0, 0, w, h);

    const energy = audioEngine.bass * 0.65 + audioEngine.mid * 0.35;
    const boost = isPlaying ? 1 + energy * 0.5 : 1;

    const blobs = [
      {
        x: w * (0.3 + 0.12 * Math.sin(phase * 0.38)),
        y: h * (0.42 + 0.1 * Math.cos(phase * 0.33)),
        r: Math.max(w, h) * 0.48 * boost,
        col: state.palette.c1,
        alpha: 0.25 + energy * 0.24,
      },
      {
        x: w * (0.72 + 0.14 * Math.cos(phase * 0.29)),
        y: h * (0.58 + 0.12 * Math.sin(phase * 0.44)),
        r: Math.max(w, h) * 0.45 * boost,
        col: state.palette.c2,
        alpha: 0.2 + energy * 0.2,
      },
    ];

    bgCtx.globalCompositeOperation = "screen";
    for (const b of blobs) {
      const g = bgCtx.createRadialGradient(b.x, b.y, 0, b.x, b.y, b.r);
      g.addColorStop(0, rgbStr(b.col, Math.min(0.6, b.alpha)));
      g.addColorStop(1, rgbStr(b.col, 0));
      bgCtx.fillStyle = g;
      bgCtx.beginPath();
      bgCtx.arc(b.x, b.y, b.r, 0, Math.PI * 2);
      bgCtx.fill();
    }
    bgCtx.globalCompositeOperation = "source-over";
  }

  function drawRadialHalo(isPlaying) {
    const w = radCanvas.width;
    const h = radCanvas.height;
    const cx = w / 2;
    const cy = h / 2;
    radCtx.clearRect(0, 0, w, h);

    const baseR = w * 0.34;
    const bins = 64;

    radCtx.save();
    radCtx.beginPath();
    for (let i = 0; i <= bins; i++) {
      const idx = i % bins;
      const angle = (idx / bins) * Math.PI * 2 - Math.PI / 2;
      let amp = 0;
      if (isPlaying && audioEngine.freqData) {
        const fIdx = Math.floor((idx / bins) * 60);
        amp = (audioEngine.freqData[fIdx] || 0) / 255;
      } else {
        amp = 0.03 + 0.025 * Math.sin(angle * 3 + phase * 1.2);
      }

      const r = baseR + amp * 18 + audioEngine.bass * 8;
      const x = cx + Math.cos(angle) * r;
      const y = cy + Math.sin(angle) * r;
      if (i === 0) radCtx.moveTo(x, y);
      else radCtx.lineTo(x, y);
    }
    radCtx.closePath();
    const grad = radCtx.createLinearGradient(0, 0, w, h);
    grad.addColorStop(0, rgbStr(state.palette.c1, 0.8));
    grad.addColorStop(0.5, rgbStr(state.palette.c2, 0.72));
    grad.addColorStop(1, rgbStr(state.palette.c3, 0.8));
    radCtx.strokeStyle = grad;
    radCtx.lineWidth = isPlaying ? 1.8 : 1.0;
    radCtx.stroke();
    radCtx.restore();
  }

  function drawPanoramaWave(isPlaying) {
    const w = waveCanvas.width;
    const h = waveCanvas.height;
    waveCtx.clearRect(0, 0, w, h);

    waveCtx.strokeStyle = "rgba(239, 236, 230, 0.1)";
    waveCtx.lineWidth = 1;
    waveCtx.beginPath();
    waveCtx.moveTo(0, h / 2);
    waveCtx.lineTo(w, h / 2);
    waveCtx.stroke();

    if (state.vizMode === "pulse") {
      const pts = 110;
      waveCtx.beginPath();
      for (let i = 0; i <= pts; i++) {
        const norm = i / pts;
        const x = norm * w;
        const env = Math.sin(norm * Math.PI);
        let sample = Math.sin(norm * 14 + phase * 1.6) * 0.08;
        if (isPlaying && audioEngine.timeData) {
          const tIdx = Math.floor(norm * (audioEngine.timeData.length - 1));
          sample = (audioEngine.timeData[tIdx] - 128) / 128;
        }
        const y = h / 2 + sample * (h * 0.44) * env;
        if (i === 0) waveCtx.moveTo(x, y);
        else waveCtx.lineTo(x, y);
      }
      waveCtx.strokeStyle = rgbStr(state.palette.c1, 0.92);
      waveCtx.lineWidth = 2.2;
      waveCtx.stroke();
      return;
    }

    if (state.vizMode === "spectrum") {
      const bars = 72;
      const gap = w / bars;
      const bw = Math.max(2, gap * 0.45);
      for (let i = 0; i < bars; i++) {
        const norm = i / bars;
        const env = 0.35 + 0.65 * Math.sin(norm * Math.PI);
        let val = 0.06 + 0.04 * Math.sin(phase * 1.8 + i * 0.3);
        if (isPlaying && audioEngine.freqData) {
          const distFromCenter = Math.abs(norm - 0.5) * 2;
          const fIdx = Math.floor(distFromCenter * 68);
          val = Math.max(0.05, (audioEngine.freqData[fIdx] || 0) / 255);
        }
        const halfH = Math.max(3, val * (h * 0.44) * env);
        const x = i * gap + (gap - bw) / 2;
        const g = waveCtx.createLinearGradient(0, h / 2 - halfH, 0, h / 2 + halfH);
        g.addColorStop(0, rgbStr(state.palette.c1, 0.92));
        g.addColorStop(0.5, rgbStr(state.palette.c2, 0.72));
        g.addColorStop(1, rgbStr(state.palette.c3, 0.92));
        waveCtx.fillStyle = g;
        waveCtx.fillRect(x, h / 2 - halfH, bw, halfH * 2);
      }
      return;
    }

    const layers = [
      { mult: 1.0, col: state.palette.c1, alpha: 0.94, lw: 2.4, shift: 0, fillAlpha: 0.12 },
      { mult: 0.72, col: state.palette.c2, alpha: 0.68, lw: 1.6, shift: 1.5, fillAlpha: 0.05 },
      { mult: 0.46, col: state.palette.c3, alpha: 0.5, lw: 1.2, shift: 2.9, fillAlpha: 0 },
    ];

    const pts = 96;
    for (const layer of layers) {
      const coords = [];
      for (let i = 0; i <= pts; i++) {
        const norm = i / pts;
        const x = norm * w;
        const env = Math.sin(norm * Math.PI);
        let y = h / 2;
        if (isPlaying && audioEngine.freqData) {
          const fIdx = Math.floor(Math.abs(norm - 0.5) * 2 * 56);
          const freqVal = (audioEngine.freqData[fIdx] || 0) / 255;
          const tVal = audioEngine.timeData ? (audioEngine.timeData[i % audioEngine.timeData.length] - 128) / 128 : 0;
          const amp = (freqVal * 0.68 + Math.abs(tVal) * 0.45) * (h * 0.44) * layer.mult;
          y = h / 2 + Math.sin(norm * 11 + phase * 3.8 + layer.shift) * amp * env;
        } else {
          const amp = (6 + 3.5 * Math.sin(phase * 0.9 + layer.shift)) * layer.mult;
          y = h / 2 + Math.sin(norm * 7 + phase * 1.3 + layer.shift) * amp * env;
        }
        coords.push({ x, y });
      }

      waveCtx.beginPath();
      waveCtx.moveTo(coords[0].x, coords[0].y);
      for (let i = 1; i < coords.length - 1; i++) {
        const xc = (coords[i].x + coords[i + 1].x) / 2;
        const yc = (coords[i].y + coords[i + 1].y) / 2;
        waveCtx.quadraticCurveTo(coords[i].x, coords[i].y, xc, yc);
      }
      waveCtx.lineTo(w, h / 2);
      waveCtx.strokeStyle = rgbStr(layer.col, layer.alpha);
      waveCtx.lineWidth = layer.lw;
      waveCtx.stroke();

      if (layer.fillAlpha > 0) {
        waveCtx.lineTo(w, h / 2);
        waveCtx.lineTo(0, h / 2);
        waveCtx.closePath();
        waveCtx.fillStyle = rgbStr(layer.col, layer.fillAlpha);
        waveCtx.fill();
      }
    }
  }

  function frame() {
    const isPlaying = sampleAudio();
    phase += isPlaying ? 0.018 + audioEngine.bass * 0.032 : 0.007;
    lerpPalette();
    drawFluidStage(isPlaying);
    drawRadialHalo(isPlaying);
    drawPanoramaWave(isPlaying);
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
}

async function loadData() {
  const [artist, works, charts] = await Promise.all([
    fetch("./data/artist.json").then((r) => r.json()),
    fetch("./data/works.json").then((r) => r.json()),
    fetch("./data/charts.json").then((r) => r.json()),
  ]);
  state.artist = artist;
  state.works = works;
  state.charts = charts;
  state.playableWorks = works.filter((w) => isPlayableWork(w));
}

function renderHeaderAndMetrics() {
  const { artist, charts, playableWorks, works } = state;
  el("artistName").textContent = artist.nickname;
  el("cardArtistGrade").textContent = `${artist.star_level_title} · ${works.length} WORKS`;
  el("stageArtistGradeLine").textContent = `${artist.star_level_title} · ${formatNum(artist.fans_count)} 歌友关注 · ${artist.listen_display}+ 收听`;
  el("changbaProfileBtn").href = artist.changba_profile_url;

  setImgWithFallback(el("artistAvatar"), artist.local_avatar || FALLBACK_AVATAR);
  setImgWithFallback(el("stageArtistPortrait"), artist.local_avatar || FALLBACK_AVATAR);

  el("playableCountBadge").textContent = `${playableWorks.length} / ${works.length}`;
  el("allCountInline").textContent = playableWorks.length;
  el("queueCount").textContent = playableWorks.length;
  el("catalogTotalCount").textContent = formatNum(works.length);

  el("kpiWorks").textContent = formatNum(works.length);
  el("kpiListens").textContent = `${artist.listen_display}+`;
  el("kpiFans").textContent = formatNum(artist.fans_count);
  el("kpiFlowers").textContent = formatNum(charts.summary.total_flowers);
  el("kpiComments").textContent = formatNum(charts.summary.total_comments);

  el("quickStatsGrid").innerHTML = [
    { v: formatNum(works.length), l: "PUBLIC WORKS" },
    { v: `${artist.listen_display}+`, l: "TOTAL LISTENS" },
    { v: formatNum(charts.summary.total_flowers), l: "FLOWERS" },
    { v: formatNum(charts.summary.total_comments), l: "COMMENTS" },
  ]
    .map((s) => `<div class="ov-cell"><strong>${s.v}</strong><span>${s.l}</span></div>`)
    .join("");

  const top3 = (charts.verified_top_charts?.by_hot || []).slice(0, 3);
  el("quickTop3").innerHTML = top3
    .map(
      (item, i) => `
      <div class="quick-top-row" data-play-or-open="${escapeHtml(item.enworkid)}" data-url="${escapeHtml(item.changba_url)}">
        <span>0${i + 1} · ${escapeHtml(item.songname)}</span>
        <span style="font-family:var(--font-mono);font-size:0.72rem;color:var(--ink-dim);">HEAT ${item.hotnum}</span>
      </div>
    `
    )
    .join("");

  el("quickTop3")
    .querySelectorAll("[data-play-or-open]")
    .forEach((row) => {
      row.addEventListener("click", () => {
        const hasLocal = state.playableWorks.some((w) => w.enworkid === row.dataset.playOrOpen);
        if (hasLocal) playOrToggleById(row.dataset.playOrOpen);
        else window.open(row.dataset.url, "_blank", "noopener");
      });
    });
}

function updateSpotlight(work) {
  if (!work) return;
  const audio = el("audioEl");
  const isThisLoaded = audio.dataset.enworkid === work.enworkid;
  const isPlaying = isThisLoaded && !audio.paused;

  const cover = coverSrc(work);
  el("trackCatalogNo").textContent = `NO. ${String(work.index).padStart(3, "0")}`;
  el("spotlightTitle").textContent = work.songname;
  el("nowArtistLine").textContent = work.duet_partners?.length
    ? `${state.artist.nickname} × ${work.duet_partners.join(" & ")}`
    : `${state.artist.nickname} · 唱吧翻唱现场`;

  el("spotlightNote").textContent = work.description || "唱吧公开声乐现场，点击播放感受实时旋律声场。";
  el("spotlightChangbaLink").href = work.changba_url;

  setImgWithFallback(el("spotlightCover"), cover);
  extractPaletteFromImage(cover);

  el("spotlightEq").classList.toggle("active", isPlaying);
  el("spotlightStatus").textContent = isPlaying
    ? "ON AIR · LIVE SPECTRUM"
    : state.pendingAutoPlay
      ? "RANDOM READY · CLICK ANYWHERE TO PLAY"
      : "STANDBY · PRESS PLAY";
  el("stagePlayIcon").outerHTML = isPlaying
    ? SVG_PAUSE_MAIN.replace("<svg ", '<svg id="stagePlayIcon" ')
    : SVG_PLAY_MAIN.replace("<svg ", '<svg id="stagePlayIcon" ');

  const metrics = [
    `PLAYS ${formatNum(work.listennum)}`,
    `FLOWERS ${formatNum(work.flowernum)}`,
    `COMMENTS ${formatNum(work.commentnum)}`,
  ];
  if (work.hotnum != null) metrics.push(`HEAT ${work.hotnum}`);
  el("spotlightMetrics").innerHTML = metrics.map((m) => `<span>${escapeHtml(m)}</span>`).join("");

  const commentsWrap = el("spotlightComments");
  if (work.featured_comments?.length) {
    commentsWrap.innerHTML = work.featured_comments
      .slice(0, 3)
      .map(
        (c) => `
        <div class="echo-row">
          <strong>${escapeHtml(c.nickname)}</strong>
          <span>${escapeHtml(c.content)}</span>
        </div>
      `
      )
      .join("");
  } else {
    commentsWrap.innerHTML = `<div class="echo-row"><span>前往唱吧原作品页查看全部听友互动留言。</span></div>`;
  }

  renderQueue();
}

function renderQueue() {
  const audio = el("audioEl");
  const currentId = audio.dataset.enworkid || "";
  el("queueList").innerHTML = state.playableWorks
    .map(
      (w, idx) => `
      <div class="q-row ${w.enworkid === currentId ? "active" : ""}" data-qidx="${idx}">
        <span class="q-idx">${w.enworkid === currentId ? "▶" : String(idx + 1).padStart(2, "0")}</span>
        <img class="q-thumb" src="${escapeHtml(coverSrc(w))}" referrerpolicy="no-referrer" alt="" onerror="this.src='${FALLBACK_AVATAR}'" />
        <div class="q-info">
          <div class="q-title">${escapeHtml(w.songname)}</div>
          <div class="q-sub">${escapeHtml(w.duet_partners?.length ? `合唱：${w.duet_partners.join(" × ")}` : w.description || "个人独唱")}</div>
        </div>
        <span class="q-stat">${formatNum(w.listennum)}</span>
      </div>
    `
    )
    .join("");

  el("queueList")
    .querySelectorAll("[data-qidx]")
    .forEach((row) => {
      row.addEventListener("click", () => playByIndex(Number(row.dataset.qidx)));
    });
}

function renderFeatured() {
  const filter = state.featuredFilter;
  const audio = el("audioEl");
  const currentId = audio.dataset.enworkid || "";

  let list = state.playableWorks;
  if (filter === "top") list = list.filter((w) => w.is_top_pick || w.listennum >= 1000);
  else if (filter === "latest") list = list.filter((w) => w.collection === "latest");
  else if (filter === "live") list = list.filter((w) => /live/i.test(w.songname));
  else if (filter === "duet") list = list.filter((w) => w.is_duet || w.duet_partners?.length);

  const grid = el("featuredGrid");
  if (!list.length) {
    grid.innerHTML = `<div class="ledger-note">当前筛选条件下暂无站内曲目</div>`;
    return;
  }

  grid.innerHTML = list
    .map((w, idx) => {
      const isPlaying = currentId === w.enworkid && !audio.paused;
      const isActive = currentId === w.enworkid;
      let tag = "SOLO";
      if (w.is_top_pick || w.listennum >= 1000) tag = "SIGNATURE";
      else if (/live/i.test(w.songname)) tag = "LIVE";
      else if (w.is_duet || w.duet_partners?.length) tag = "DUET";

      const sub = w.duet_partners?.length
        ? `合唱：${w.duet_partners.join(" × ")}`
        : w.description || `${formatNum(w.flowernum)} 鲜花 · ${formatNum(w.commentnum)} 评论`;

      return `
        <article class="c-track-tile ${isActive ? "is-playing" : ""}" data-play="${escapeHtml(w.enworkid)}">
          <div class="c-tile-cover">
            <img src="${escapeHtml(coverSrc(w))}" referrerpolicy="no-referrer" alt="${escapeHtml(w.songname)}" onerror="this.src='${FALLBACK_AVATAR}'" />
            <div class="c-tile-hover">${isPlaying ? SVG_PAUSE_SM : SVG_PLAY_SM}</div>
          </div>
          <div class="c-tile-body">
            <div class="c-tile-meta">
              <span class="${tag === "SIGNATURE" ? "c-tile-tag" : ""}">${String(idx + 1).padStart(2, "0")} · ${tag}</span>
              <span>💐 ${formatNum(w.flowernum)}</span>
            </div>
            <h3 class="c-tile-title" title="${escapeHtml(w.songname)}">${escapeHtml(w.songname)}</h3>
            <p class="c-tile-sub" title="${escapeHtml(sub)}">${escapeHtml(sub)}</p>
          </div>
          <div class="c-tile-plays">${formatNum(w.listennum)}<br />PLAYS</div>
        </article>
      `;
    })
    .join("");

  grid.querySelectorAll("[data-play]").forEach((card) => {
    card.addEventListener("click", () => playOrToggleById(card.dataset.play));
  });
}

function renderHonorsAndCharts() {
  const { charts } = state;
  el("honorsGrid").innerHTML = (charts.official_honors_verified || [])
    .map(
      (h) => `
      <div class="plaque-box">
        <div class="plaque-cat">${escapeHtml(h.category)}</div>
        <h3>${escapeHtml(h.title)}</h3>
        <p>${escapeHtml(h.detail)}</p>
      </div>
    `
    )
    .join("");

  renderRankList();
  renderAppChartRecords();
}

function renderRankList() {
  const key = state.activeChartKey;
  const list = state.charts.verified_top_charts?.[key] || [];
  const playableSet = new Set(state.playableWorks.map((w) => w.enworkid));

  const valOf = (item) => {
    if (key === "by_hot") return item.hotnum || 0;
    if (key === "by_listen") return item.listennum || 0;
    if (key === "by_flower") return item.flowernum || 0;
    return item.commentnum || 0;
  };
  const maxVal = Math.max(1, ...list.map(valOf));

  el("rankList").innerHTML = list
    .map((item, idx) => {
      const rank = idx + 1;
      const topCls = rank <= 3 ? `top${rank}` : "";
      const canPlay = playableSet.has(item.enworkid);
      const pct = Math.max(8, Math.round((valOf(item) / maxVal) * 100));

      const metrics = [
        `PLAYS ${formatNum(item.listennum)}`,
        `FLOWERS ${formatNum(item.flowernum)}`,
        `COMMENTS ${formatNum(item.commentnum)}`,
      ];
      if (item.hotnum != null) metrics.unshift(`HEAT ${item.hotnum}`);

      const actionHtml = canPlay
        ? `<button class="hairline-btn sm" type="button" data-play="${escapeHtml(item.enworkid)}">PLAY</button>`
        : `<a class="hairline-btn sm" href="${escapeHtml(item.changba_url)}" target="_blank" rel="noopener">CHANGBA ↗</a>`;

      return `
        <div class="c-row">
          <div class="c-rank ${topCls}">${String(rank).padStart(2, "0")}</div>
          <img class="c-thumb" src="${escapeHtml(item.cover_url || FALLBACK_AVATAR)}" referrerpolicy="no-referrer" alt="" onerror="this.src='${FALLBACK_AVATAR}'" />
          <div class="c-main">
            <div class="c-title">${escapeHtml(item.songname)}</div>
            <div class="c-metrics">${metrics.join(" · ")}</div>
            <div class="c-bar"><span style="width:${pct}%"></span></div>
          </div>
          <div>${actionHtml}</div>
        </div>
      `;
    })
    .join("");

  el("rankList")
    .querySelectorAll("[data-play]")
    .forEach((btn) => btn.addEventListener("click", () => playOrToggleById(btn.dataset.play)));
}

function getAllAppRecords() {
  const base = state.charts?.app_chart_records || [];
  let custom = [];
  try {
    custom = JSON.parse(localStorage.getItem(APP_CHART_STORAGE_KEY) || "[]");
  } catch {
    custom = [];
  }
  return [...base, ...custom];
}

function renderAppChartRecords() {
  el("appChartNotice").textContent = state.charts?.app_chart_records_note || "";
  const records = getAllAppRecords();
  const wrap = el("appChartList");

  if (!records.length) {
    wrap.innerHTML = `
      <div class="app-entry-row">
        <div class="app-entry-top">
          <strong>暂无已录入 App 历史具体名次</strong>
          <span class="app-entry-badge">PENDING</span>
        </div>
        <div class="app-entry-sub">点击上方「+ ADD ENTRY」即可添加她在唱吧 App 荣誉墙中的全国榜 / 地区榜记录。</div>
      </div>
    `;
    return;
  }

  wrap.innerHTML = records
    .map(
      (rec) => `
      <div class="app-entry-row">
        <div class="app-entry-top">
          <strong>${escapeHtml(rec.songname)}</strong>
          <span class="app-entry-badge">${escapeHtml(rec.board)} · ${escapeHtml(rec.rank)}</span>
        </div>
        <div class="app-entry-sub">
          ${rec.date ? `${escapeHtml(rec.date)} · ` : ""}
          ${escapeHtml(rec.note || "")}
          ${rec.changba_url ? ` <a href="${escapeHtml(rec.changba_url)}" target="_blank" rel="noopener" style="color:var(--accent-1)">原作品 ↗</a>` : ""}
        </div>
      </div>
    `
    )
    .join("");
}

function getFilteredCatalog() {
  const q = el("catalogSearch").value.trim().toLowerCase();
  const filter = el("catalogFilter").value;
  const sort = el("catalogSort").value;

  let items = state.works.filter((w) => {
    if (filter === "playable" && w.status !== "playable") return false;
    if (filter === "duet" && !w.is_duet && !(w.duet_partners && w.duet_partners.length)) return false;
    if (filter === "mv" && !w.ismv) return false;
    if (filter === "live" && !/live/i.test(w.songname)) return false;
    if (q) {
      const hay = `${w.songname} ${w.description || ""} ${(w.duet_partners || []).join(" ")}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  if (sort === "listen") items = [...items].sort((a, b) => b.listennum - a.listennum);
  else if (sort === "hot") items = [...items].sort((a, b) => (b.hotnum || 0) - (a.hotnum || 0));
  else if (sort === "flower") items = [...items].sort((a, b) => b.flowernum - a.flowernum);
  else if (sort === "comment") items = [...items].sort((a, b) => b.commentnum - a.commentnum);
  return items;
}

function renderCatalog() {
  const filtered = getFilteredCatalog();
  const visible = filtered.slice(0, state.catalogShown);
  el("catalogShowing").textContent = `MATCHED ${filtered.length} TRACKS · SHOWING ${visible.length}`;

  const listEl = el("catalogList");
  listEl.innerHTML = visible
    .map((w) => {
      const isPlayable = isPlayableWork(w);
      const isForbidden = w.status === "forbidden";
      const subParts = [];
      if (w.ismv) subParts.push("MV");
      if (w.duet_partners?.length) subParts.push(`合唱：${w.duet_partners.join(" × ")}`);
      else if (w.is_duet) subParts.push("合唱");
      if (w.description) subParts.push(w.description);
      if (isForbidden) subParts.push("平台限制播放");

      let actionHtml = `<a class="hairline-btn sm" href="${escapeHtml(w.changba_url)}" target="_blank" rel="noopener">CHANGBA ↗</a>`;
      if (isPlayable) {
        actionHtml = `<button class="hairline-btn sm" type="button" data-play="${escapeHtml(w.enworkid)}">PLAY</button>`;
      } else if (isForbidden) {
        actionHtml = `<span style="font-family:var(--font-mono);font-size:0.65rem;color:var(--ink-dim)">RESTRICTED</span>`;
      }

      return `
        <div class="d-row">
          <div class="d-num">${String(w.index).padStart(3, "0")}</div>
          <img class="d-thumb" src="${escapeHtml(coverSrc(w))}" referrerpolicy="no-referrer" alt="" onerror="this.src='${FALLBACK_AVATAR}'" />
          <div class="d-main">
            <div class="d-name">${escapeHtml(w.songname)}</div>
            <div class="d-sub">${escapeHtml(subParts.join(" · ") || "唱吧声乐作品")}</div>
          </div>
          <div class="d-stats">
            <span>${formatNum(w.listennum)} PLAYS</span>
            <span>${formatNum(w.flowernum)} FLW</span>
            <span>${formatNum(w.commentnum)} CMT</span>
            ${w.hotnum != null ? `<span>HEAT ${w.hotnum}</span>` : ""}
          </div>
          <div>${actionHtml}</div>
        </div>
      `;
    })
    .join("");

  listEl.querySelectorAll("[data-play]").forEach((btn) => {
    btn.addEventListener("click", () => playOrToggleById(btn.dataset.play));
  });

  const moreBtn = el("loadMoreCatalogBtn");
  moreBtn.hidden = visible.length >= filtered.length;
  moreBtn.textContent = `LOAD MORE (${filtered.length - visible.length} REMAINING)`;
}

function cueTrackByIndex(idx) {
  if (idx < 0 || idx >= state.playableWorks.length) return null;
  const work = state.playableWorks[idx];
  const audio = el("audioEl");

  state.currentIndex = idx;
  audio.src = audioSrc(work);
  audio.dataset.enworkid = work.enworkid;

  el("dockTitle").textContent = work.songname;
  el("dockSub").textContent = work.duet_partners?.length
    ? `${state.artist.nickname} × ${work.duet_partners.join(" & ")}`
    : state.artist.nickname;
  setImgWithFallback(el("dockCover"), coverSrc(work));
  syncPlaybackUI();
  updateSpotlight(work);
  return work;
}

function playByIndex(idx) {
  state.pendingAutoPlay = false;
  ensureAudioGraph();
  const work = cueTrackByIndex(idx);
  if (!work) return;
  el("audioEl")
    .play()
    .catch((err) => {
      if (err?.name !== "NotAllowedError") console.warn("Playback failed:", err);
    });
}

function playOrToggleById(enworkid) {
  const idx = state.playableWorks.findIndex((w) => w.enworkid === enworkid);
  if (idx === -1) return;

  state.pendingAutoPlay = false;
  ensureAudioGraph();
  const audio = el("audioEl");
  if (audio.dataset.enworkid === enworkid) {
    if (audio.paused) audio.play().catch(() => {});
    else audio.pause();
    syncPlaybackUI();
    updateSpotlight(state.playableWorks[idx]);
    return;
  }
  playByIndex(idx);
}

function playNext(step = 1) {
  const total = state.playableWorks.length;
  if (!total) return;

  if (state.playMode === "shuffle" && total > 1) {
    let nextIdx = state.currentIndex;
    while (nextIdx === state.currentIndex) {
      nextIdx = Math.floor(Math.random() * total);
    }
    playByIndex(nextIdx);
    return;
  }

  const base = state.currentIndex < 0 ? 0 : state.currentIndex;
  const nextIdx = (base + step + total) % total;
  playByIndex(nextIdx);
}

function syncPlaybackUI() {
  const audio = el("audioEl");
  const isPlaying = Boolean(audio.src) && !audio.paused;
  el("playPauseIcon").outerHTML = isPlaying
    ? SVG_PAUSE_SM.replace("<svg ", '<svg id="playPauseIcon" ')
    : SVG_PLAY_SM.replace("<svg ", '<svg id="playPauseIcon" ');

  if (state.currentIndex >= 0) {
    updateSpotlight(state.playableWorks[state.currentIndex]);
  }
  renderFeatured();
}

function bindPlayer() {
  const audio = el("audioEl");

  const toggleMain = () => {
    state.pendingAutoPlay = false;
    ensureAudioGraph();
    if (!audio.src && state.playableWorks.length) {
      const idx = state.playMode === "shuffle" ? Math.floor(Math.random() * state.playableWorks.length) : 0;
      playByIndex(idx);
      return;
    }
    if (audio.paused) audio.play().catch(() => {});
    else audio.pause();
    syncPlaybackUI();
  };

  el("stagePlayBtn").addEventListener("click", toggleMain);
  el("playPauseBtn").addEventListener("click", toggleMain);
  el("artworkFrame").addEventListener("click", toggleMain);

  el("stagePrevBtn").addEventListener("click", () => playNext(-1));
  el("stageNextBtn").addEventListener("click", () => playNext(1));
  el("prevBtn").addEventListener("click", () => playNext(-1));
  el("nextBtn").addEventListener("click", () => playNext(1));

  const cycleMode = () => {
    const order = ["order", "loop", "shuffle"];
    const labels = { order: "ORDER", loop: "REPEAT", shuffle: "SHUFFLE" };
    state.playMode = order[(order.indexOf(state.playMode) + 1) % order.length];
    el("modeBtn").textContent = labels[state.playMode];
    el("stageModeText").textContent = labels[state.playMode];
  };
  el("stageModeBtn").addEventListener("click", cycleMode);
  el("modeBtn").addEventListener("click", cycleMode);

  const setVolume = (val) => {
    const num = Number(val);
    el("stageVolumeSlider").value = num;
    el("volumeSlider").value = num;
    if (audioEngine.gain) {
      audioEngine.gain.gain.value = num;
    } else {
      audio.volume = num;
    }
  };
  el("stageVolumeSlider").addEventListener("input", (e) => setVolume(e.target.value));
  el("volumeSlider").addEventListener("input", (e) => setVolume(e.target.value));

  const seekOnClick = (e) => {
    if (!audio.duration) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    audio.currentTime = ratio * audio.duration;
  };
  el("stageProgressWrap").addEventListener("click", seekOnClick);
  el("progressBarWrap").addEventListener("click", seekOnClick);

  audio.addEventListener("timeupdate", () => {
    const pct = audio.duration ? (audio.currentTime / audio.duration) * 100 : 0;
    el("stageProgressFill").style.width = `${pct}%`;
    el("progressFill").style.width = `${pct}%`;
    el("stageCurrentTime").textContent = formatTime(audio.currentTime);
    el("stageDuration").textContent = formatTime(audio.duration);
    el("timeDisplay").textContent = `${formatTime(audio.currentTime)} / ${formatTime(audio.duration)}`;
  });

  audio.addEventListener("play", syncPlaybackUI);
  audio.addEventListener("pause", syncPlaybackUI);
  audio.addEventListener("ended", () => {
    if (state.playMode === "loop") {
      audio.currentTime = 0;
      audio.play().catch(() => {});
    } else {
      playNext(1);
    }
  });
}

function bindUI() {
  // Background photo scene switcher
  el("sceneBtn").addEventListener("click", () => {
    state.sceneMode = state.sceneMode === "twilight" ? "shore" : "twilight";
    el("scenePhotoA").classList.toggle("active", state.sceneMode === "twilight");
    el("scenePhotoB").classList.toggle("active", state.sceneMode === "shore");
    el("sceneBtnLabel").textContent = state.sceneMode === "twilight" ? "SCENE: TWILIGHT" : "SCENE: SHORE";
  });

  el("vizModeBtn").addEventListener("click", () => {
    const modes = ["aurora", "spectrum", "pulse"];
    const labels = {
      aurora: "WAVE: AURORA",
      spectrum: "WAVE: SPECTRUM",
      pulse: "WAVE: OSCILLATOR",
    };
    state.vizMode = modes[(modes.indexOf(state.vizMode) + 1) % modes.length];
    el("vizModeLabel").textContent = labels[state.vizMode];
  });

  document.querySelectorAll(".desk-tab").forEach((tab) => {
    tab.addEventListener("click", () => {
      document.querySelectorAll(".desk-tab").forEach((t) => t.classList.remove("active"));
      document.querySelectorAll(".desk-pane").forEach((p) => p.classList.remove("active"));
      tab.classList.add("active");
      const target = tab.dataset.pane;
      if (target === "story") el("paneStory").classList.add("active");
      else if (target === "queue") el("paneQueue").classList.add("active");
      else if (target === "stats") el("paneStats").classList.add("active");
    });
  });

  const dock = el("playerDock");
  const navLinks = document.querySelectorAll(".h-link");
  const sections = ["playerStage", "featured", "charts", "catalog"].map((id) => el(id));

  const onScroll = () => {
    const y = window.scrollY;
    const stageH = el("playerStage")?.offsetHeight || 720;
    dock.classList.toggle("visible", y > stageH * 0.62);

    let activeId = "playerStage";
    for (const sec of sections) {
      if (sec && y >= sec.offsetTop - 220) activeId = sec.id;
    }
    navLinks.forEach((a) => a.classList.toggle("active", a.dataset.nav === activeId));
  };
  window.addEventListener("scroll", onScroll, { passive: true });
  onScroll();

  el("featuredFilters").querySelectorAll("[data-filter]").forEach((btn) => {
    btn.addEventListener("click", () => {
      el("featuredFilters").querySelectorAll(".strip-tab").forEach((p) => p.classList.remove("active"));
      btn.classList.add("active");
      state.featuredFilter = btn.dataset.filter;
      renderFeatured();
    });
  });

  el("chartTabs").querySelectorAll("[data-chart]").forEach((btn) => {
    btn.addEventListener("click", () => {
      el("chartTabs").querySelectorAll(".strip-tab").forEach((t) => t.classList.remove("active"));
      btn.classList.add("active");
      state.activeChartKey = btn.dataset.chart;
      renderRankList();
    });
  });

  ["catalogSearch", "catalogFilter", "catalogSort"].forEach((id) => {
    el(id).addEventListener("input", () => {
      state.catalogShown = state.catalogPageSize;
      renderCatalog();
    });
  });

  el("loadMoreCatalogBtn").addEventListener("click", () => {
    state.catalogShown += state.catalogPageSize;
    renderCatalog();
  });

  const modal = el("chartModal");
  el("addChartBtn").addEventListener("click", () => (modal.hidden = false));
  el("closeModalBtn").addEventListener("click", () => (modal.hidden = true));
  el("cancelModalBtn").addEventListener("click", () => (modal.hidden = true));

  el("chartForm").addEventListener("submit", (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const entry = {
      songname: String(fd.get("songname") || "").trim(),
      board: String(fd.get("board") || "").trim(),
      rank: String(fd.get("rank") || "").trim(),
      date: String(fd.get("date") || "").trim(),
      changba_url: String(fd.get("changba_url") || "").trim(),
      note: String(fd.get("note") || "").trim(),
    };
    let custom = [];
    try {
      custom = JSON.parse(localStorage.getItem(APP_CHART_STORAGE_KEY) || "[]");
    } catch {
      custom = [];
    }
    custom.unshift(entry);
    localStorage.setItem(APP_CHART_STORAGE_KEY, JSON.stringify(custom));
    e.target.reset();
    modal.hidden = true;
    renderAppChartRecords();
  });

  el("exportChartsBtn").addEventListener("click", () => {
    const merged = {
      ...state.charts,
      app_chart_records: getAllAppRecords(),
    };
    const blob = new Blob([JSON.stringify(merged, null, 2)], { type: "application/json;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "charts.json";
    a.click();
    URL.revokeObjectURL(a.href);
  });
}

function startRandomAutoPlay() {
  const total = state.playableWorks.length;
  if (!total) return;

  el("modeBtn").textContent = "SHUFFLE";
  el("stageModeText").textContent = "SHUFFLE";

  const randomIdx = Math.floor(Math.random() * total);
  if (!cueTrackByIndex(randomIdx)) return;

  const audio = el("audioEl");
  const armVisualizerOnGesture = () => {
    const attach = () => {
      ensureAudioGraph();
      window.removeEventListener("pointerdown", attach, true);
      window.removeEventListener("keydown", attach, true);
    };
    window.addEventListener("pointerdown", attach, { capture: true, once: true });
    window.addEventListener("keydown", attach, { capture: true, once: true });
  };

  const unlockPendingOnGesture = () => {
    state.pendingAutoPlay = true;
    syncPlaybackUI();
    const resume = (e) => {
      window.removeEventListener("pointerdown", resume, true);
      window.removeEventListener("keydown", resume, true);
      if (!state.pendingAutoPlay) return;
      state.pendingAutoPlay = false;
      // If the user's first click targets another track, playback control, or external link, yield to that click.
      if (
        e?.target?.closest?.(
          "[data-play], [data-qidx], #stagePlayBtn, #playPauseBtn, #artworkFrame, #stageNextBtn, #stagePrevBtn, #nextBtn, #prevBtn, a[href]"
        )
      ) {
        return;
      }
      ensureAudioGraph();
      audio.play().catch(() => {});
      syncPlaybackUI();
    };
    window.addEventListener("pointerdown", resume, { capture: true, once: true });
    window.addEventListener("keydown", resume, { capture: true, once: true });
  };

  const playPromise = audio.play();
  if (playPromise && typeof playPromise.then === "function") {
    playPromise
      .then(() => {
        state.pendingAutoPlay = false;
        syncPlaybackUI();
        armVisualizerOnGesture();
      })
      .catch(() => {
        unlockPendingOnGesture();
      });
  } else {
    armVisualizerOnGesture();
  }
}

async function init() {
  try {
    await loadData();
    renderHeaderAndMetrics();
    if (!state.playableWorks.length) {
      updateSpotlight(state.works[0]);
    }
    renderFeatured();
    renderHonorsAndCharts();
    renderCatalog();
    bindPlayer();
    bindUI();
    startVisualLoop();
    startRandomAutoPlay();
  } catch (err) {
    console.error(err);
    el("spotlightTitle").textContent = "数据加载失败";
    el("spotlightNote").textContent = "请通过本地 HTTP 服务或 Cloudflare Pages 打开页面。";
  }
}

init();
