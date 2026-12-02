export function createRealtimeController(options = {}) {
  const {
    socketFactory,
    setStatus = () => {},
    refresh = () => {},
    onMessage = () => {},
    onEvent = () => {},
    isVisible = () => true,
    timers = typeof globalThis !== "undefined" ? globalThis : window,
    random = Math.random,
    connectionTimeoutMs = 6_500,
    heartbeatIntervalMs = 20_000,
    pollIntervalMs = 60_000,
    retryInitialMs = 500,
    retryMaxMs = 8_000,
    refreshOnStart = true,
  } = options;

  if (typeof socketFactory !== "function") {
    throw new TypeError("socketFactory must be a function");
  }

  const setTimer = timers.setTimeout.bind(timers);
  const clearTimer = timers.clearTimeout.bind(timers);
  const setRepeatingTimer = timers.setInterval.bind(timers);
  const clearRepeatingTimer = timers.clearInterval.bind(timers);
  const SOCKET_CONNECTING = 0;
  const SOCKET_OPEN = 1;

  let socket = null;
  let retryTimer = null;
  let connectTimer = null;
  let heartbeatTimer = null;
  let pollTimer = null;
  let retryDelay = retryInitialMs;
  let stopped = true;

  function emit(type) {
    try { onEvent({ type, at: Date.now() }); } catch {}
  }

  function clearConnectTimer() {
    if (connectTimer === null) return;
    clearTimer(connectTimer);
    connectTimer = null;
  }

  function clearHeartbeatTimer() {
    if (heartbeatTimer === null) return;
    clearRepeatingTimer(heartbeatTimer);
    heartbeatTimer = null;
  }

  function clearRetryTimer() {
    if (retryTimer === null) return;
    clearTimer(retryTimer);
    retryTimer = null;
  }

  function refreshSafely(reason) {
    try {
      const task = refresh(reason);
      if (task && typeof task.catch === "function") task.catch(() => {});
    } catch {}
  }

  function startFallbackPolling({ immediate = false } = {}) {
    if (pollTimer !== null) return;
    if (immediate && isVisible()) refreshSafely("fallback");
    pollTimer = setRepeatingTimer(() => {
      if (!stopped && isVisible()) refreshSafely("fallback");
    }, pollIntervalMs);
  }

  function stopFallbackPolling() {
    if (pollTimer === null) return;
    clearRepeatingTimer(pollTimer);
    pollTimer = null;
  }

  function scheduleReconnect() {
    if (stopped || retryTimer !== null) return;
    const delay = retryDelay;
    retryDelay = Math.min(retryMaxMs, Math.round(retryDelay * 1.8));
    const randomValue = Number(random());
    const jitter = 0.85 + (Number.isFinite(randomValue) ? Math.min(1, Math.max(0, randomValue)) : 0.5) * 0.3;
    retryTimer = setTimer(() => {
      retryTimer = null;
      connect();
    }, Math.round(delay * jitter));
  }

  function disconnect(current) {
    if (socket !== current) return;
    socket = null;
    clearConnectTimer();
    clearHeartbeatTimer();
    try { current.close(); } catch {}
    if (stopped) return;
    setStatus("Syncing", "polling");
    startFallbackPolling({ immediate: true });
    scheduleReconnect();
  }

  function startHeartbeat(current) {
    clearHeartbeatTimer();
    heartbeatTimer = setRepeatingTimer(() => {
      if (socket !== current || stopped) {
        clearHeartbeatTimer();
        return;
      }
      try { current.send("ping"); } catch { disconnect(current); }
    }, heartbeatIntervalMs);
  }

  function connect() {
    if (stopped) return;
    if (socket && (socket.readyState === SOCKET_OPEN || socket.readyState === SOCKET_CONNECTING)) return;

    clearRetryTimer();
    emit("connecting");

    let current;
    try {
      current = socketFactory();
    } catch {
      emit("socket_factory_error");
      setStatus("Syncing", "polling");
      startFallbackPolling({ immediate: true });
      scheduleReconnect();
      return;
    }

    socket = current;
    connectTimer = setTimer(() => {
      if (socket === current) emit("timeout");
      disconnect(current);
    }, connectionTimeoutMs);

    current.onopen = () => {
      if (socket !== current || stopped) {
        try { current.close(); } catch {}
        return;
      }
      clearConnectTimer();
      retryDelay = retryInitialMs;
      emit("open");
      setStatus("Live", "live");
      stopFallbackPolling();
      startHeartbeat(current);
    };
    current.onmessage = (event) => {
      if (socket === current && !stopped) onMessage(event);
    };
    current.onclose = () => {
      if (socket === current) emit("closed");
      disconnect(current);
    };
    current.onerror = () => {
      if (socket === current) emit("error");
      disconnect(current);
    };
  }

  function start() {
    if (!stopped) return;
    stopped = false;
    setStatus("Syncing", "polling");
    emit("start");
    startFallbackPolling({ immediate: refreshOnStart });
    connect();
  }

  function resume() {
    if (stopped) return;
    if (isVisible()) refreshSafely("resume");
    connect();
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    emit("stop");
    clearConnectTimer();
    clearHeartbeatTimer();
    clearRetryTimer();
    stopFallbackPolling();
    const current = socket;
    socket = null;
    try { current && current.close(); } catch {}
  }

  return { start, resume, stop };
}

const BANGKOK_OFFSET_MS = 7 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_CHART_POINTS = 2_000;

function bangkokDay(now = Date.now()) {
  return new Date(now + BANGKOK_OFFSET_MS).toISOString().slice(0, 10);
}

function addDateToWindow(window, date) {
  return {
    min_date: !window?.min_date || date < window.min_date ? date : window.min_date,
    max_date: !window?.max_date || date > window.max_date ? date : window.max_date,
  };
}

export function applyRealtimeShot(currentState = {}, message = {}, now = Date.now()) {
  const id = String(message && message.id != null ? message.id : "").trim();
  const createdAt = Number(message && message.created_at);
  const shotMs = Number(message && message.shot_ms);
  if (!id || !Number.isFinite(createdAt) || !Number.isFinite(shotMs) || shotMs <= 0) {
    return { state: currentState, applied: false, reason: "invalid" };
  }
  const shiftedDate = new Date(createdAt + BANGKOK_OFFSET_MS);
  if (!Number.isFinite(shiftedDate.getTime())) {
    return { state: currentState, applied: false, reason: "invalid" };
  }

  const rows = Array.isArray(currentState.rows) ? currentState.rows : [];
  const analysis = currentState.analysis && typeof currentState.analysis === "object"
    ? currentState.analysis
    : null;
  const points = Array.isArray(analysis?.shot_points) ? analysis.shot_points : [];
  const realtimeIds = Array.isArray(currentState.realtimeIds) ? currentState.realtimeIds : [];
  if (
    realtimeIds.includes(id)
    || rows.some((row) => String(row && row.id) === id)
    || points.some((point) => String(point && point.id) === id)
  ) {
    return { state: currentState, applied: false, reason: "duplicate" };
  }

  const shotDate = shiftedDate.toISOString().slice(0, 10);
  const bucket = shotMs < 20_000
    ? "under20"
    : shotMs < 25_000
      ? "20to25"
      : shotMs < 28_000
        ? "25to28"
        : shotMs <= 30_000
          ? "28to30"
          : "over30";
  const consistent = shotMs >= 24_000 && shotMs <= 27_000 ? 1 : 0;
  const percent = (part, total) => total > 0 ? Math.round(part * 100 / total) : 0;
  const row = {
    id,
    created_at: createdAt,
    shot_ms: shotMs,
    brew_counter: message.brew_counter == null ? null : Number(message.brew_counter),
    avg_ms: message.avg_ms == null ? null : Number(message.avg_ms),
  };
  const next = {
    ...currentState,
    window: addDateToWindow(currentState.window, shotDate),
    realtimeIds: [id, ...realtimeIds.filter((knownId) => knownId !== id)].slice(0, 200),
  };

  let shotsChanged = false;
  if (shotDate === currentState.date) {
    shotsChanged = true;
    const currentDay = currentState.daySummary || {};
    const dayTotal = (Number(currentDay.total) || 0) + 1;
    const dayConsistent = (Number(currentDay.consistent) || 0) + consistent;
    next.daySummary = {
      ...currentDay,
      total: dayTotal,
      consistent: dayConsistent,
      consistency_percent: percent(dayConsistent, dayTotal),
    };

    const selectedFilter = currentState.filter || "all";
    if (selectedFilter === "all" || selectedFilter === bucket) {
      const total = (Number(currentState.total) || 0) + 1;
      const currentPagination = currentState.pagination || {};
      const pageSize = Math.max(1, Number(currentPagination.page_size) || 5);
      const page = Math.max(1, Number(currentPagination.page) || Number(currentState.page) || 1);
      next.total = total;
      next.pagination = {
        ...currentPagination,
        page,
        page_size: pageSize,
        page_count: Math.max(1, Math.ceil(total / pageSize)),
      };
      if (page === 1) {
        next.rows = [row, ...rows]
          .sort((left, right) => Number(right.created_at) - Number(left.created_at)
            || (right.brew_counter ?? -Infinity) - (left.brew_counter ?? -Infinity)
            || (left.id < right.id ? 1 : left.id > right.id ? -1 : 0))
          .slice(0, pageSize);
      }
    }
  }

  const today = bangkokDay(now);
  const analysisWindow = {
    ...addDateToWindow(currentState.analysisWindow || analysis?.window, shotDate),
    max_date: today,
  };
  next.analysisWindow = analysisWindow;

  const currentRange = currentState.analysisRange || analysis?.range || {};
  const analysisRange = { ...currentRange };
  if (currentState.analysisAllHistory) {
    if (!analysisRange.start_date || shotDate < analysisRange.start_date) analysisRange.start_date = shotDate;
    if (!analysisRange.end_date || shotDate > analysisRange.end_date) analysisRange.end_date = shotDate;
  }
  next.analysisRange = analysisRange;
  const inRange = Boolean(
    analysisRange.start_date
    && analysisRange.end_date
    && shotDate >= analysisRange.start_date
    && shotDate <= analysisRange.end_date
  );

  const recentStart = bangkokDay(now - 29 * DAY_MS);
  const inRecent = shotDate >= recentStart && shotDate <= today;
  const analysisChanged = Boolean(analysis && (inRange || inRecent));

  if (analysisChanged) {
    const nextAnalysis = {
      ...analysis,
      range: analysisRange,
      window: analysisWindow,
    };

    if (inRange) {
      const oldTotal = Number(analysis.total) || 0;
      const oldSum = Number.isFinite(Number(analysis.sum_ms))
        ? Number(analysis.sum_ms)
        : (Number(analysis.average_ms) || 0) * oldTotal;
      const total = oldTotal + 1;
      const sumMs = oldSum + shotMs;
      const totalConsistent = (Number(analysis.consistent) || 0) + consistent;
      nextAnalysis.total = total;
      nextAnalysis.sum_ms = sumMs;
      nextAnalysis.average_ms = sumMs / total;
      nextAnalysis.consistent = totalConsistent;
      nextAnalysis.consistency_percent = percent(totalConsistent, total);
      nextAnalysis.buckets = {
        ...(analysis.buckets || {}),
        [bucket]: (Number(analysis.buckets && analysis.buckets[bucket]) || 0) + 1,
      };

      const daily = Array.isArray(analysis.daily) ? analysis.daily : [];
      const dailyIndex = daily.findIndex((entry) => entry && entry.date === shotDate);
      const oldDay = dailyIndex >= 0 ? daily[dailyIndex] : { date: shotDate, count: 0, sum_ms: 0, consistent: 0 };
      const oldDayCount = Number(oldDay.count) || 0;
      const oldDaySum = Number.isFinite(Number(oldDay.sum_ms))
        ? Number(oldDay.sum_ms)
        : (Number(oldDay.average_ms) || 0) * oldDayCount;
      const dayCount = oldDayCount + 1;
      const daySum = oldDaySum + shotMs;
      const dayConsistent = (Number(oldDay.consistent) || 0) + consistent;
      const updatedDay = {
        ...oldDay,
        date: shotDate,
        count: dayCount,
        sum_ms: daySum,
        consistent: dayConsistent,
        average_ms: daySum / dayCount,
        consistency_percent: percent(dayConsistent, dayCount),
      };
      const nextDaily = [...daily];
      if (dailyIndex >= 0) nextDaily[dailyIndex] = updatedDay;
      else nextDaily.push(updatedDay);
      nextAnalysis.daily = nextDaily.sort((left, right) => String(left.date).localeCompare(String(right.date)));

      if (Array.isArray(analysis.shot_points)) {
        if (total > MAX_CHART_POINTS) {
          delete nextAnalysis.shot_points;
          nextAnalysis.chart_mode = "daily";
          nextAnalysis.points_omitted = "point_limit";
        } else {
          nextAnalysis.shot_points = [...analysis.shot_points, { id, created_at: createdAt, shot_ms: shotMs }]
            .sort((left, right) => Number(left.created_at) - Number(right.created_at) || String(left.id).localeCompare(String(right.id)));
        }
      }
    }

    if (inRecent) {
      const recent = analysis.recent_30d || {};
      const recentTotal = (Number(recent.total) || 0) + 1;
      const recentConsistent = (Number(recent.consistent) || 0) + consistent;
      nextAnalysis.recent_30d = { total: recentTotal, consistent: recentConsistent };
      nextAnalysis.consistency_30d_percent = percent(recentConsistent, recentTotal);
    }
    next.analysis = nextAnalysis;
  }

  return { state: next, applied: true, shotsChanged, analysisChanged, shotDate };
}

// Reuse a pending request for identical normalized queries. An HTTP result may
// already include a shot received on the socket, so merging events would risk
// counting it twice in summaries. Keep the live state and retry that read once.
function createRequestLane(read, revision) {
  const pending = new Map();
  let active;
  let completed;

  function snapshot(path) {
    if (!pending.has(path)) {
      const version = revision();
      const promise = read(path).then((body) => ({ body, version })).finally(() => pending.delete(path));
      pending.set(path, promise);
    }
    return pending.get(path);
  }

  function run(path, { start, accept, fail, coalesce }) {
    if (active?.path === path) return active.promise;
    if (coalesce && completed?.path === path && completed.version === revision() && Date.now() - completed.at < 750) {
      return Promise.resolve(true);
    }
    const request = { path };
    active = request;
    start();
    request.promise = (async () => {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const { body, version } = await snapshot(path);
        if (active !== request) return false;
        if (version !== revision()) continue;
        accept(body);
        completed = { path, version, at: Date.now() };
        return true;
      }
      throw new Error("live_update_during_refresh");
    })().catch((error) => {
      if (active === request) fail(error);
      return false;
    }).finally(() => {
      if (active === request) active = null;
    });
    return request.promise;
  }

  return { run, cancel: () => { active = null; } };
}

function clientApp() {
  const TARGET_MS = 25_000;
  const BUCKETS = [
    { key: "under20", label: "<20s", name: "Very fast", color: "#899eb7" },
    { key: "20to25", label: "20–25s", name: "Fast", color: "#b49f82" },
    { key: "25to28", label: "25–28s", name: "In range", color: "#92b79c" },
    { key: "28to30", label: "28–30s", name: "Slow", color: "#c99b64" },
    { key: "over30", label: ">30s", name: "Very slow", color: "#d08c7d" },
  ];

  const state = {
    date: "",
    filter: "all",
    rows: [],
    total: 0,
    page: 1,
    pagination: { page: 1, page_size: 5, page_count: 1 },
    daySummary: { total: 0, consistent: 0, consistency_percent: 0 },
    analysis: null,
    window: { min_date: "", max_date: "" },
    analysisRange: { start_date: "", end_date: "" },
    analysisWindow: { min_date: "", max_date: "" },
    analysisAllHistory: false,
    chartMode: "shots",
    realtimeIds: [],
  };

  const elements = {
    table: document.getElementById("shotsTable"),
    shotDateForm: document.getElementById("shotDateForm"),
    date: document.getElementById("dateInput"),
    resultCount: document.getElementById("resultCount"),
    pagination: document.getElementById("pagination"),
    filterChips: document.getElementById("filterChips"),
    bucketMix: document.getElementById("bucketMix"),
    chart: document.getElementById("trendChart"),
    analysisDateForm: document.getElementById("analysisDateForm"),
    analysisStart: document.getElementById("analysisStart"),
    analysisEnd: document.getElementById("analysisEnd"),
    analysisAll: document.getElementById("analysisAll"),
    analysisPeriod: document.getElementById("analysisPeriod"),
    analysisStatus: document.getElementById("analysisStatus"),
    livePill: document.getElementById("livePill"),
    liveStatus: document.getElementById("liveStatus"),
    toast: document.getElementById("toast"),
    dialog: document.getElementById("shotDialog"),
    dialogClose: document.getElementById("dialogClose"),
  };

  let liveRevision = 0;
  let shotSelection;
  let analysisSelection;
  let shotDataKey;
  let analysisDataKey;
  const shotsLane = createRequestLane(apiJson, () => liveRevision);
  const analysisLane = createRequestLane(apiJson, () => liveRevision);
  let toastTimer = null;
  let needsAnalysisReconcile = false;
  let needsShotReconcile = false;

  function escapeHtml(value) {
    return String(value == null ? "" : value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#039;");
  }

  function formatShot(ms) {
    const value = Number(ms);
    return Number.isFinite(value) ? (value / 1000).toFixed(2) + "s" : "--.--s";
  }

  function formatClock(ms) {
    const date = new Date(Number(ms));
    if (!Number.isFinite(date.getTime())) return "—";
    return new Intl.DateTimeFormat("en-GB", {
      timeZone: "Asia/Bangkok",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    }).format(date);
  }

  function formatDateLabel(dateText) {
    if (!dateText) return "—";
    const parts = dateText.split("-");
    return parts.length === 3 ? parts[2] + "/" + parts[1] + "/" + parts[0] : dateText;
  }

  function formatDateCompact(dateText) {
    if (!dateText) return "—";
    const parts = dateText.split("-");
    if (parts.length !== 3) return dateText;
    const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    return parts[2] + " " + (months[Number(parts[1]) - 1] || parts[1]);
  }

  function shotDate(ms) {
    const value = Number(ms);
    if (!Number.isFinite(value)) return "";
    return new Date(value + 7 * 60 * 60 * 1000).toISOString().slice(0, 10);
  }

  function bucketFor(ms) {
    const value = Number(ms);
    if (!Number.isFinite(value)) return "unknown";
    if (value < 20_000) return "under20";
    if (value < 25_000) return "20to25";
    if (value < 28_000) return "25to28";
    if (value <= 30_000) return "28to30";
    return "over30";
  }

  function bucketInfo(key) {
    return BUCKETS.find((bucket) => bucket.key === key) || {
      key: "unknown",
      label: "—",
      name: "Unknown",
      color: "#777168",
    };
  }

  function deltaInfo(ms) {
    const value = Number(ms);
    if (!Number.isFinite(value)) return { text: "—", className: "" };
    const delta = (value - TARGET_MS) / 1000;
    if (Math.abs(delta) < 0.005) return { text: "On target", className: "" };
    return {
      text: (delta > 0 ? "+" : "−") + Math.abs(delta).toFixed(2) + "s",
      className: delta > 0 ? "positive" : "negative",
    };
  }

  async function apiJson(url) {
    const response = await fetch(url, { cache: "no-store" });
    let body;
    try { body = await response.json(); } catch { body = null; }
    if (!response.ok || !body || body.ok === false) {
      throw new Error(body && body.error ? body.error : "request_failed");
    }
    return body;
  }

  function isDate(value) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value || "")) return false;
    const date = new Date(value + "T00:00:00Z");
    return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
  }

  function dateInWindow(value, bounds) {
    return isDate(value) && (!bounds.min_date || value >= bounds.min_date)
      && (!bounds.max_date || value <= bounds.max_date);
  }

  function normalizeShotSelection(selection = {}) {
    const page = Number.parseInt(selection.page, 10);
    return {
      date: dateInWindow(selection.date, state.window) ? selection.date : state.window.max_date || state.date,
      filter: BUCKETS.some(({ key }) => key === selection.filter) ? selection.filter : "all",
      page: Number.isFinite(page) ? Math.min(10_000, Math.max(1, page)) : 1,
    };
  }

  function normalizeAnalysisSelection(selection = {}) {
    const bounds = state.analysisWindow;
    const latest = bounds.max_date || bangkokDay();
    const all = Boolean(selection.all);
    let start = all ? bounds.min_date || latest : dateInWindow(selection.start, bounds) ? selection.start : latest;
    let end = all ? latest : dateInWindow(selection.end, bounds) ? selection.end : latest;
    if (start > end) [start, end] = [end, start];
    return { start, end, all, mode: selection.mode === "daily" ? "daily" : "shots" };
  }

  function shotSelectionFromUrl(url) {
    return normalizeShotSelection({
      date: url.searchParams.get("date"),
      filter: url.searchParams.get("bucket"),
      page: url.searchParams.get("page"),
    });
  }

  function analysisSelectionFromUrl(url) {
    const params = url.searchParams;
    const start = params.get("analysis_start");
    const end = params.get("analysis_end");
    const mode = params.get("view");
    const all = params.get("analysis_all") === "1";
    if (url.hash !== "#analysis" && params.get("analysis") !== "1" && !all
      && mode !== "shots" && mode !== "daily" && !isDate(start) && !isDate(end)) return null;
    return normalizeAnalysisSelection({ start, end, all, mode });
  }

  function setShotParams(params, selection) {
    if (selection.date) params.set("date", selection.date);
    else params.delete("date");
    if (selection.filter !== "all") params.set("bucket", selection.filter);
    else params.delete("bucket");
    if (selection.page > 1) params.set("page", String(selection.page));
    else params.delete("page");
  }

  function shotPath(selection) {
    const params = new URLSearchParams();
    setShotParams(params, selection);
    return pathWithQuery("/api/shots", params);
  }

  function analysisPath(selection) {
    if (!selection) return "";
    const params = new URLSearchParams();
    if (selection.all) params.set("all", "1");
    else {
      if (selection.start) params.set("start", selection.start);
      if (selection.end) params.set("end", selection.end);
    }
    if (selection.mode === "shots") params.set("include_points", "1");
    return pathWithQuery("/api/analysis", params);
  }

  function pathWithQuery(path, params) {
    const query = params.toString();
    return path + (query ? "?" + query : "");
  }

  function pageHref(shots, analysis, hash) {
    const url = new URL(location.href);
    setShotParams(url.searchParams, shots);
    for (const key of ["analysis", "analysis_start", "analysis_end", "analysis_all", "view"]) url.searchParams.delete(key);
    if (analysis) {
      url.searchParams.set("analysis", "1");
      url.searchParams.set("view", analysis.mode);
      if (analysis.all) url.searchParams.set("analysis_all", "1");
      else {
        if (analysis.start) url.searchParams.set("analysis_start", analysis.start);
        if (analysis.end) url.searchParams.set("analysis_end", analysis.end);
      }
    }
    return pathWithQuery(url.pathname, url.searchParams) + hash;
  }

  function applyShotData(body, initial = false) {
    state.rows = Array.isArray(body.data) ? body.data : [];
    state.total = Number(body.total) || 0;
    state.pagination = normalizePagination(body.pagination, state.total);
    state.page = state.pagination.page;
    state.daySummary = body.day_summary || { total: 0, consistent: 0, consistency_percent: 0 };
    state.date = body.selected_date || "";
    state.filter = body.bucket || shotSelection?.filter || "all";
    state.window = body.window || state.window;
    if (!state.analysis) {
      state.analysisWindow = {
        min_date: state.window.min_date,
        max_date: initial && isDate(elements.analysisEnd.max) ? elements.analysisEnd.max : bangkokDay(),
      };
    }
    shotSelection = normalizeShotSelection({ date: state.date, filter: state.filter, page: state.page });
    shotDataKey = shotPath(shotSelection);
    renderShots();
    syncControls();
    updateSelectedMetrics();
  }

  function applyAnalysisData(analysis) {
    if (!analysis?.range) throw new Error("invalid_analysis");
    state.analysis = analysis;
    state.analysisRange = analysis.range;
    state.analysisWindow = analysis.window || state.analysisWindow;
    state.analysisAllHistory = analysisSelection.all;
    state.chartMode = actualChartMode(analysis);
    analysisSelection = normalizeAnalysisSelection({
      ...analysisSelection, start: analysis.range.start_date, end: analysis.range.end_date,
    });
    analysisDataKey = analysisPath(analysisSelection);
    renderAnalysis();
    setAnalysisStatus(analysisNotice(analysis.points_omitted), analysis.points_omitted ? "notice" : "ready");
    syncControls();
  }

  function hydrateInitialState() {
    const template = document.getElementById("initialState");
    if (!template) return false;
    try {
      const source = template.content ? template.content.textContent : template.textContent;
      const initial = JSON.parse(source || "{}");
      if (!initial.shots) return false;
      applyShotData(initial.shots, true);
      const url = new URL(location.href);
      const intent = analysisSelectionFromUrl(url);
      if (initial.analysis?.range) {
        analysisSelection = intent || normalizeAnalysisSelection({
          start: initial.analysis.range.start_date,
          end: initial.analysis.range.end_date,
          mode: actualChartMode(initial.analysis),
        });
        applyAnalysisData(initial.analysis);
      } else {
        selectAnalysis(intent);
      }
      return true;
    } catch {
      return false;
    }
  }

  function loadShots({ background = false } = {}) {
    const key = shotPath(shotSelection);
    const changing = shotDataKey !== key;
    return shotsLane.run(key, {
      coalesce: background && !changing,
      start: () => { if (changing) renderLoading(); },
      accept: applyShotData,
      fail: () => {
        if (changing) renderTableError();
        showToast("Could not load the shot log. Try again.");
      },
    });
  }

  function loadAnalysis({ background = false } = {}) {
    if (!analysisSelection) return;
    const key = analysisPath(analysisSelection);
    return analysisLane.run(key, {
      coalesce: background && analysisDataKey === key,
      start: () => { if (!state.analysis) setAnalysisStatus("Loading analysis…", "loading"); },
      accept: (body) => applyAnalysisData(body.data),
      fail: () => setAnalysisStatus(state.analysis
        ? "Could not refresh analysis. The last result is still shown."
        : "Could not load analysis. Select Analysis to try again.", "error"),
    });
  }

  function selectShots(selection) {
    shotSelection = normalizeShotSelection(selection);
    syncControls();
    if (shotPath(shotSelection) !== shotDataKey) loadShots();
    else {
      shotsLane.cancel();
      renderShots();
    }
  }

  function selectAnalysis(selection) {
    const previous = analysisSelection;
    analysisSelection = selection ? normalizeAnalysisSelection(selection) : null;
    if (previous && analysisSelection && state.analysis && previous.mode !== analysisSelection.mode
      && previous.all === analysisSelection.all && (previous.all
        || (previous.start === analysisSelection.start && previous.end === analysisSelection.end))) {
      const days = (Date.parse(analysisSelection.end) - Date.parse(analysisSelection.start)) / DAY_MS + 1;
      const reason = analysisSelection.all ? "all_history"
        : days > 30 ? "range_limit"
          : state.analysis.total > MAX_CHART_POINTS ? "point_limit" : "";
      if (analysisSelection.mode === "daily" || reason) {
        const analysis = { ...state.analysis, chart_mode: "daily" };
        delete analysis.shot_points;
        delete analysis.points_omitted;
        if (analysisSelection.mode === "shots") analysis.points_omitted = reason;
        analysisLane.cancel();
        applyAnalysisData(analysis);
        return;
      }
    }
    const key = analysisPath(analysisSelection);
    if (!key || key !== analysisDataKey) {
      analysisDataKey = null;
      state.analysis = null;
      state.analysisAllHistory = Boolean(analysisSelection?.all);
      state.chartMode = analysisSelection?.mode || "shots";
      state.analysisRange = {};
      renderAnalysis();
    }
    syncControls();
    if (key && key !== analysisDataKey) loadAnalysis();
    else if (!key) {
      analysisLane.cancel();
      needsAnalysisReconcile = false;
      setAnalysisStatus("Open Analysis to load these stats.", "idle");
    }
  }

  function renderLoading() {
    elements.table.innerHTML = '<tr class="loading-row"><td colspan="6"><span class="loading-line"></span></td></tr>';
    elements.resultCount.textContent = "Loading shots…";
  }

  function renderTableError() {
    elements.table.innerHTML = '<tr><td class="empty-state" colspan="6">The shot log could not be loaded.</td></tr>';
    elements.resultCount.textContent = "Unavailable";
  }

  function renderShots() {
    if (state.rows.length === 0) {
      const message = state.filter === "all"
        ? "No extractions were recorded on this day."
        : "No extractions match this time range.";
      elements.table.innerHTML = '<tr><td class="empty-state" colspan="6">' + message + "</td></tr>";
    } else {
      elements.table.innerHTML = state.rows.map((row, index) => {
        const delta = deltaInfo(row.shot_ms);
        const bucket = bucketInfo(bucketFor(row.shot_ms));
        const brew = Number.isFinite(Number(row.brew_counter)) ? "#" + Math.trunc(Number(row.brew_counter)) : "—";
        const value = Number(row.shot_ms);
        const targetClass = Number.isFinite(value) && value >= 24_000 && value <= 27_000 ? " target" : "";
        return '<tr tabindex="0" data-row-index="' + index + '">' +
          '<td><span class="brew-number">' + escapeHtml(brew) + "</span></td>" +
          "<td>" + escapeHtml(formatClock(row.created_at)) + "</td>" +
          '<td><span class="shot-value">' + escapeHtml(formatShot(row.shot_ms)) + "</span></td>" +
          '<td><span class="delta ' + delta.className + '">' + escapeHtml(delta.text) + "</span></td>" +
          '<td><span class="class-tag' + targetClass + '">' + escapeHtml(bucket.name) + "</span></td>" +
          '<td><span class="row-arrow" aria-hidden="true">↗</span></td>' +
          "</tr>";
      }).join("");
    }

    const filterText = state.filter === "all" ? "shots" : bucketInfo(state.filter).label + " shots";
    elements.resultCount.textContent = state.total + " " + filterText;
  }

  function normalizePagination(value, total) {
    const pageSize = Math.max(1, Number(value && value.page_size) || 5);
    const pageCount = Math.max(1, Number(value && value.page_count) || Math.ceil(total / pageSize) || 1);
    const page = Math.min(pageCount, Math.max(1, Number(value && value.page) || 1));
    return { page, page_size: pageSize, page_count: pageCount };
  }

  function paginationItems(page, pageCount) {
    if (pageCount <= 7) return Array.from({ length: pageCount }, (_, index) => index + 1);
    if (page <= 4) return [1, 2, 3, 4, 5, "ellipsis", pageCount];
    if (page >= pageCount - 3) return [1, "ellipsis", pageCount - 4, pageCount - 3, pageCount - 2, pageCount - 1, pageCount];
    return [1, "ellipsis", page - 1, page, page + 1, "ellipsis", pageCount];
  }

  function paginationHref(targetPage) {
    return pageHref({ ...shotSelection, page: targetPage }, null, "#shot-log");
  }

  function renderPagination() {
    if (!elements.pagination) return;
    const total = state.total;
    const meta = normalizePagination(state.pagination, total);
    const page = meta.page;
    const pageCount = meta.page_count;
    const start = total === 0 ? 0 : (page - 1) * meta.page_size + 1;
    const end = Math.min(total, page * meta.page_size);
    const summary = total === 0 ? "No shots on this day" : "Showing " + start + "–" + end + " of " + total + " shots";
    if (total === 0 || pageCount === 1) {
      elements.pagination.className = "pagination-shell" + (total === 0 ? " is-empty" : "");
      elements.pagination.innerHTML = '<span class="page-summary" id="pageSummary">' + summary + "</span>";
      return;
    }
    const control = (targetPage, label, direction) => targetPage < 1 || targetPage > pageCount
      ? '<span class="page-button disabled" aria-disabled="true"><span aria-hidden="true">' + label + '</span><span class="sr-only">' + direction + " page</span></span>"
      : '<a class="page-button" href="' + escapeHtml(paginationHref(targetPage)) + '" aria-label="' + direction + ' page"><span aria-hidden="true">' + label + "</span></a>";
    const pages = paginationItems(page, pageCount).map((item) => item === "ellipsis"
      ? '<span class="page-ellipsis" aria-hidden="true">…</span>'
      : '<a class="page-number' + (item === page ? " active" : "") + '" href="' + escapeHtml(paginationHref(item)) + '"' + (item === page ? ' aria-current="page"' : "") + ">" + item + "</a>"
    ).join("");
    elements.pagination.className = "pagination-shell";
    elements.pagination.setAttribute("aria-label", "Shot log pages");
    elements.pagination.innerHTML = '<span class="page-summary" id="pageSummary">' + summary + '</span><div class="pagination-controls">' +
      control(page - 1, "‹", "Previous") + '<span class="page-numbers">' + pages + "</span>" + control(page + 1, "›", "Next") + "</div>";
  }

  function syncControls() {
    if (!shotSelection) return;
    elements.date.value = shotSelection.date;
    elements.date.min = state.window.min_date || "";
    elements.date.max = state.window.max_date || "";
    for (const link of document.querySelectorAll("a[data-shot-date][data-date-step]")) {
      const step = Number(link.dataset.dateStep);
      const candidate = isDate(shotSelection.date) && (step === -1 || step === 1)
        ? new Date(Date.parse(shotSelection.date + "T00:00:00Z") + step * DAY_MS).toISOString().slice(0, 10)
        : "";
      const enabled = dateInWindow(candidate, state.window);
      link.dataset.shotDate = enabled ? candidate : "";
      link.classList.toggle("disabled", !enabled);
      if (enabled) {
        link.href = pageHref({ ...shotSelection, date: candidate, page: 1 }, null, "#shot-log");
        link.removeAttribute("aria-disabled");
        link.removeAttribute("tabindex");
      } else {
        link.removeAttribute("href");
        link.setAttribute("aria-disabled", "true");
        link.setAttribute("tabindex", "-1");
      }
    }
    for (const link of document.querySelectorAll("a[data-filter]")) {
      const filter = link.dataset.filter;
      link.classList.toggle("active", filter === shotSelection.filter);
      link.href = pageHref({ ...shotSelection, filter, page: 1 }, null, "#shot-log");
    }
    for (const link of document.querySelectorAll("a[data-dashboard-section]")) {
      link.href = pageHref(shotSelection, null, "#" + link.dataset.dashboardSection);
    }
    if (shotPath(shotSelection) === shotDataKey) renderPagination();

    const selection = normalizeAnalysisSelection(analysisSelection || {});
    elements.analysisStart.value = selection.start || "";
    elements.analysisEnd.value = selection.end || "";
    elements.analysisStart.min = state.analysisWindow.min_date || "";
    elements.analysisStart.max = state.analysisWindow.max_date || "";
    elements.analysisEnd.min = state.analysisWindow.min_date || "";
    elements.analysisEnd.max = state.analysisWindow.max_date || "";
    elements.analysisAll.classList.toggle("active", selection.all);
    elements.analysisAll.href = pageHref(shotSelection, { ...selection, all: true }, "#analysis");
    for (const link of document.querySelectorAll("a[data-analysis-open]")) {
      link.href = pageHref(shotSelection, selection, "#analysis");
    }
    for (const link of document.querySelectorAll("a[data-chart-mode]")) {
      const mode = link.dataset.chartMode;
      const active = mode === state.chartMode;
      link.classList.toggle("active", active);
      if (active) link.setAttribute("aria-current", "page");
      else link.removeAttribute("aria-current");
      link.href = pageHref(shotSelection, { ...selection, mode }, "#analysis");
    }
  }

  function updateSelectedMetrics() {
    document.getElementById("metricSelectedDate").textContent = formatDateCompact(state.date);
    document.getElementById("metricSelectedCount").textContent = (Number(state.daySummary.total) || 0) + " shots";
    document.getElementById("metricDailyConsistency").textContent = (Number(state.daySummary.consistency_percent) || 0) + "%";
    const latest = state.rows[0];
    document.getElementById("heroLatest").textContent = latest ? formatShot(latest.shot_ms) : "--.--s";
  }

  function renderHeroMetrics() {
    const analysis = state.analysis;
    document.getElementById("metricTotal").textContent = analysis ? String(analysis.total || 0) : "—";
    document.getElementById("metricAverage").textContent = analysis?.total ? formatShot(analysis.average_ms) : "—";
    document.getElementById("heroConsistency").textContent = analysis
      ? (Number(analysis.consistency_30d_percent) || 0) + "%"
      : "—";
  }

  function actualChartMode(analysis) {
    if (analysis.chart_mode === "shots" || analysis.chart_mode === "daily") return analysis.chart_mode;
    return Array.isArray(analysis.shot_points) ? "shots" : "daily";
  }

  function analysisNotice(reason) {
    if (reason === "all_history") return "Showing daily averages for all history. Select a shorter range to view individual shots.";
    if (reason === "range_limit") return "Showing daily averages. Individual shots are available for up to 30 days.";
    if (reason === "point_limit") return "Showing daily averages. Individual shots are available for ranges of up to 2,000 shots.";
    return "";
  }

  function setAnalysisStatus(message, status) {
    if (!elements.analysisStatus) return;
    elements.analysisStatus.textContent = message;
    elements.analysisStatus.dataset.state = status;
  }

  function renderAnalysis() {
    const analysis = state.analysis;
    elements.analysisPeriod.textContent = analysis ? analysisPeriodText(analysis) : "Open analysis to see this range.";
    elements.bucketMix.innerHTML = analysis ? bucketMixMarkup(analysis) : "";
    elements.chart.innerHTML = analysis ? trendChartMarkup(analysis, state.chartMode) : "";
    elements.chart.setAttribute("aria-label", state.chartMode === "shots"
      ? "Extraction time by shot chart" : "Daily average extraction time chart");
    renderHeroMetrics();
  }

  function analysisPeriodText(analysis) {
    if (!analysis || !analysis.range) return "No analysis range available";
    const range = analysis.range;
    const label = state.analysisAllHistory ? "All history" : "Selected range";
    return label + " · " + formatDateLabel(range.start_date) + " → " + formatDateLabel(range.end_date) + " · " + (Number(analysis.total) || 0) + " shots · " + (Number(analysis.consistency_percent) || 0) + "% consistent at 24–27s";
  }

  function bucketMixMarkup(analysis) {
    const buckets = analysis && analysis.buckets ? analysis.buckets : {};
    const total = analysis ? Number(analysis.total) || 0 : 0;
    const cx = 132;
    const cy = 122;
    const outerRadius = 104;
    const innerRadius = 54;
    let angle = -90;
    const segments = BUCKETS.map((bucket, index) => {
      const count = Number(buckets[bucket.key]) || 0;
      const span = total > 0 ? count / total * 360 : 0;
      const start = angle;
      const end = angle + Math.min(span, 359.99);
      angle = end;
      return { index, bucket, count, start, end, span };
    });
    const slices = segments.map(({ index, bucket, count, start, end, span }) => {
      if (span <= 0) return "";
      const gap = Math.min(1.2, span * 0.08);
      const path = pieSlicePath(cx, cy, outerRadius, innerRadius, start + gap / 2, end - gap / 2);
      const percent = total > 0 ? Math.round(count * 100 / total) : 0;
      return '<path class="pie-slice slice-' + bucket.key + '" style="--slice-delay:' + (index * 70) + 'ms" d="' + path + '" fill="url(#donut-slice-' + bucket.key + ')"><title>' + escapeHtml(bucket.label) + ' · ' + count + ' shots · ' + percent + '%</title></path>';
    }).join("");
    const labels = segments.map(({ count, start, span }) => {
      const percent = total > 0 ? Math.round(count * 100 / total) : 0;
      if (span <= 0 || percent < 8) return "";
      const mid = start + span / 2;
      const point = polarPoint(cx, cy, (outerRadius + innerRadius) / 2, mid);
      return '<text class="pie-slice-label" x="' + point.x.toFixed(2) + '" y="' + (point.y + 3).toFixed(2) + '" text-anchor="middle">' + percent + '%</text>';
    }).join("");
    const legend = segments.map(({ index, bucket, count }) => {
      const percent = total > 0 ? Math.round(count * 100 / total) : 0;
      const shotLabel = count + ' ' + (count === 1 ? 'shot' : 'shots');
      return '<button class="donut-legend-row" type="button" data-donut-key="' + bucket.key + '" style="--legend-color:' + bucket.color + ';--legend-delay:' + (index * 55) + 'ms" aria-label="' + escapeHtml(bucket.label) + ': ' + percent + '%, ' + shotLabel + '"><span class="donut-legend-label"><i></i>' + escapeHtml(bucket.label) + '</span><span class="donut-legend-value"><strong>' + percent + '%</strong><small>' + shotLabel + '</small></span></button>';
    }).join("");
    return '<div class="donut-shell"><span class="donut-orbit donut-orbit-one" aria-hidden="true"></span><span class="donut-orbit donut-orbit-two" aria-hidden="true"></span><svg class="donut-chart" viewBox="0 0 264 244" role="img" aria-label="Shot distribution by extraction time">' + donutDefsMarkup() +
      '<circle class="donut-aura" cx="' + cx + '" cy="' + cy + '" r="124"></circle><circle class="donut-track" cx="' + cx + '" cy="' + cy + '" r="' + outerRadius + '"></circle><g class="donut-slices" filter="url(#donut-depth)">' + slices + '</g>' + labels +
      '<circle class="donut-rim" cx="' + cx + '" cy="' + cy + '" r="' + outerRadius + '"></circle><circle class="donut-hole" cx="' + cx + '" cy="' + cy + '" r="' + innerRadius + '"></circle><circle class="donut-hole-ring" cx="' + cx + '" cy="' + cy + '" r="' + (innerRadius - 4) + '"></circle>' +
      '<text class="donut-total" x="' + cx + '" y="' + (cy - 3) + '" text-anchor="middle">' + total + '</text>' +
      '<text class="donut-caption" x="' + cx + '" y="' + (cy + 19) + '" text-anchor="middle">shots</text></svg></div>' +
      '<div class="donut-legend">' + legend + '</div>';
  }

  function donutDefsMarkup() {
    return '<defs><radialGradient id="donut-aura" cx="50%" cy="45%" r="65%"><stop offset="0" stop-color="#c99b64" stop-opacity=".22"></stop><stop offset=".52" stop-color="#8b6b4e" stop-opacity=".06"></stop><stop offset="1" stop-color="#171513" stop-opacity="0"></stop></radialGradient><radialGradient id="donut-core" cx="42%" cy="34%" r="76%"><stop offset="0" stop-color="#302a25"></stop><stop offset=".72" stop-color="#171513"></stop><stop offset="1" stop-color="#0e0d0c"></stop></radialGradient><linearGradient id="donut-slice-under20" x1=".1" y1="0" x2=".92" y2="1"><stop offset="0" stop-color="#c6d6e8"></stop><stop offset=".54" stop-color="#899eb7"></stop><stop offset="1" stop-color="#5d7692"></stop></linearGradient><linearGradient id="donut-slice-20to25" x1=".1" y1="0" x2=".92" y2="1"><stop offset="0" stop-color="#e5d3b6"></stop><stop offset=".54" stop-color="#b49f82"></stop><stop offset="1" stop-color="#84745e"></stop></linearGradient><linearGradient id="donut-slice-25to28" x1=".1" y1="0" x2=".92" y2="1"><stop offset="0" stop-color="#c0dec5"></stop><stop offset=".54" stop-color="#92b79c"></stop><stop offset="1" stop-color="#668d72"></stop></linearGradient><linearGradient id="donut-slice-28to30" x1=".1" y1="0" x2=".92" y2="1"><stop offset="0" stop-color="#ecc998"></stop><stop offset=".54" stop-color="#c99b64"></stop><stop offset="1" stop-color="#9c7044"></stop></linearGradient><linearGradient id="donut-slice-over30" x1=".1" y1="0" x2=".92" y2="1"><stop offset="0" stop-color="#ebbbb2"></stop><stop offset=".54" stop-color="#d08c7d"></stop><stop offset="1" stop-color="#9e5e55"></stop></linearGradient><filter id="donut-depth" x="-30%" y="-30%" width="160%" height="170%"><feDropShadow dx="0" dy="10" stdDeviation="10" flood-color="#000" flood-opacity=".3"></feDropShadow><feDropShadow dx="0" dy="-1" stdDeviation="1.5" flood-color="#fff" flood-opacity=".12"></feDropShadow></filter></defs>';
  }

  function polarPoint(cx, cy, radius, angle) {
    const radians = angle * Math.PI / 180;
    return { x: cx + radius * Math.cos(radians), y: cy + radius * Math.sin(radians) };
  }

  function pieSlicePath(cx, cy, outerRadius, innerRadius, start, end) {
    const outerStart = polarPoint(cx, cy, outerRadius, start);
    const outerEnd = polarPoint(cx, cy, outerRadius, end);
    const innerEnd = polarPoint(cx, cy, innerRadius, end);
    const innerStart = polarPoint(cx, cy, innerRadius, start);
    const large = end - start > 180 ? 1 : 0;
    return 'M' + outerStart.x.toFixed(2) + ' ' + outerStart.y.toFixed(2) +
      ' A' + outerRadius + ' ' + outerRadius + ' 0 ' + large + ' 1 ' + outerEnd.x.toFixed(2) + ' ' + outerEnd.y.toFixed(2) +
      ' L' + innerEnd.x.toFixed(2) + ' ' + innerEnd.y.toFixed(2) +
      ' A' + innerRadius + ' ' + innerRadius + ' 0 ' + large + ' 0 ' + innerStart.x.toFixed(2) + ' ' + innerStart.y.toFixed(2) + ' Z';
  }

  function trendChartMarkup(analysis, mode) {
    if (mode === "shots") return shotScatterChartMarkup(analysis);
    const rows = analysis && Array.isArray(analysis.daily)
      ? analysis.daily.filter((row) => Number.isFinite(Number(row.average_ms)))
      : [];
    if (rows.length === 0) return '<p class="chart-empty">No analysis data in this date range.</p>';

    const width = 720;
    const height = 320;
    const pad = { top: 20, right: 18, bottom: 38, left: 46 };
    const plotWidth = width - pad.left - pad.right;
    const plotHeight = height - pad.top - pad.bottom;
    const seconds = rows.map((row) => Number(row.average_ms) / 1000);
    const minY = Math.max(0, Math.floor(Math.min(20, ...seconds) - 2));
    const maxY = Math.ceil(Math.max(30, ...seconds) + 2);
    const xFor = (index) => pad.left + (rows.length === 1 ? plotWidth / 2 : index * plotWidth / (rows.length - 1));
    const yFor = (value) => pad.top + (maxY - value) * plotHeight / Math.max(1, maxY - minY);
    const points = rows.map((row, index) => ({ x: xFor(index), y: yFor(Number(row.average_ms) / 1000), row }));
    const linePath = points.map((point, index) => (index === 0 ? "M" : "L") + point.x.toFixed(2) + " " + point.y.toFixed(2)).join(" ");
    const lastPoint = points[points.length - 1];
    const areaPath = rows.length > 1
      ? linePath + " L" + lastPoint.x.toFixed(2) + " " + (height - pad.bottom) + " L" + points[0].x.toFixed(2) + " " + (height - pad.bottom) + " Z"
      : "";
    const grid = Array.from({ length: 5 }, (_, index) => {
      const value = minY + (maxY - minY) * index / 4;
      const y = yFor(value);
      return '<g><line class="trend-grid" x1="' + pad.left + '" y1="' + y.toFixed(2) + '" x2="' + (width - pad.right) + '" y2="' + y.toFixed(2) + '"></line><text class="trend-axis" x="' + (pad.left - 9) + '" y="' + (y + 3).toFixed(2) + '" text-anchor="end">' + value.toFixed(0) + "s</text></g>";
    }).join("");
    const labelIndexes = Array.from(new Set([0, Math.floor((rows.length - 1) / 2), rows.length - 1]));
    const labels = labelIndexes.map((index) => {
      const anchor = index === 0 ? "start" : index === rows.length - 1 ? "end" : "middle";
      return '<text class="trend-axis" x="' + points[index].x.toFixed(2) + '" y="' + (height - 10) + '" text-anchor="' + anchor + '">' + escapeHtml(formatDateLabel(rows[index].date)) + "</text>";
    }).join("");
    const dots = points.map((point) =>
      '<circle class="trend-point" cx="' + point.x.toFixed(2) + '" cy="' + point.y.toFixed(2) + '" r="' + (rows.length === 1 ? 6 : 4) + '"><title>' + escapeHtml(formatDateLabel(point.row.date)) + " · " + (Number(point.row.count) || 0) + " shots · " + formatShot(point.row.average_ms) + " average · " + (Number(point.row.consistency_percent) || 0) + "% consistent</title></circle>"
    ).join("");
    const bandTop = yFor(27);
    const bandBottom = yFor(24);
    const singleDayLabel = rows.length === 1
      ? '<text class="trend-single-value" x="' + (width / 2) + '" y="' + (pad.top + 25) + '" text-anchor="middle">' + formatShot(rows[0].average_ms) + ' average · ' + (Number(rows[0].count) || 0) + ' shots</text>'
      : "";

    return '<svg viewBox="0 0 ' + width + " " + height + '" aria-hidden="true">' +
      '<defs><linearGradient id="trendGradient" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#c99b64" stop-opacity=".3"></stop><stop offset="1" stop-color="#c99b64" stop-opacity="0"></stop></linearGradient></defs>' +
      '<rect class="consistency-band" x="' + pad.left + '" y="' + bandTop.toFixed(2) + '" width="' + plotWidth + '" height="' + (bandBottom - bandTop).toFixed(2) + '"></rect>' +
      grid +
      '<line class="target-line" x1="' + pad.left + '" y1="' + yFor(25).toFixed(2) + '" x2="' + (width - pad.right) + '" y2="' + yFor(25).toFixed(2) + '"></line>' +
      (areaPath ? '<path class="trend-area" d="' + areaPath + '"></path>' : "") +
      '<path class="trend-line" d="' + linePath + '"></path>' + dots + labels + singleDayLabel + "</svg>";
  }

  function shotScatterChartMarkup(analysis) {
    const points = analysis && Array.isArray(analysis.shot_points)
      ? analysis.shot_points.filter((point) => Number.isFinite(Number(point.created_at)) && Number.isFinite(Number(point.shot_ms)))
      : [];
    if (points.length === 0) return '<p class="chart-empty">No shot data in this date range.</p>';

    const width = 960;
    const height = 370;
    const pad = { top: 24, right: 22, bottom: 46, left: 48 };
    const plotWidth = width - pad.left - pad.right;
    const plotHeight = height - pad.top - pad.bottom;
    const xFor = (minutes) => pad.left + Math.max(0, Math.min(1, minutes / (23 * 60 + 30))) * plotWidth;
    const yFor = (seconds) => pad.top + (40 - Math.max(0, Math.min(40, seconds))) * plotHeight / 40;
    const yTicks = [0, 10, 20, 30, 40];
    const yGrid = yTicks.map((value) => {
      const y = yFor(value);
      return '<g><line class="scatter-grid" x1="' + pad.left + '" y1="' + y.toFixed(2) + '" x2="' + (width - pad.right) + '" y2="' + y.toFixed(2) + '"></line><text class="scatter-axis" x="' + (pad.left - 10) + '" y="' + (y + 3).toFixed(2) + '" text-anchor="end">' + value + 's</text></g>';
    }).join("");
    const xTicks = Array.from({ length: 48 }, (_, index) => index * 30);
    const xGrid = xTicks.map((minutes) => {
      const x = xFor(minutes);
      const major = minutes % 60 === 0 || minutes === 1410;
      return '<g><line class="scatter-grid' + (major ? ' major' : '') + '" x1="' + x.toFixed(2) + '" y1="' + pad.top + '" x2="' + x.toFixed(2) + '" y2="' + (height - pad.bottom) + '"></line>' + (major ? '<text class="scatter-axis" x="' + x.toFixed(2) + '" y="' + (height - 13) + '" text-anchor="' + (minutes === 0 ? 'start' : minutes === 1410 ? 'end' : 'middle') + '">' + formatTimeOfDay(minutes) + '</text>' : '') + '</g>';
    }).join("");
    const dots = points.map((point) => {
      const seconds = Number(point.shot_ms) / 1000;
      const minutes = bangkokMinutes(point.created_at);
      const bucket = bucketInfo(bucketFor(point.shot_ms));
      return '<circle class="scatter-point" cx="' + xFor(minutes).toFixed(2) + '" cy="' + yFor(seconds).toFixed(2) + '" r="3.4" fill="' + bucket.color + '"><title>' + escapeHtml(formatTimeOfDay(minutes)) + ' · ' + escapeHtml(formatShot(point.shot_ms)) + ' · ' + escapeHtml(bucket.name) + '</title></circle>';
    }).join("");
    const bandTop = yFor(27);
    const bandBottom = yFor(24);
    return '<svg class="scatter-chart" viewBox="0 0 ' + width + ' ' + height + '" role="img" aria-label="Shot extraction time by time of day">' +
      '<rect class="consistency-band" x="' + pad.left + '" y="' + bandTop.toFixed(2) + '" width="' + plotWidth + '" height="' + (bandBottom - bandTop).toFixed(2) + '"></rect>' +
      yGrid + xGrid +
      '<line class="target-line" x1="' + pad.left + '" y1="' + yFor(25).toFixed(2) + '" x2="' + (width - pad.right) + '" y2="' + yFor(25).toFixed(2) + '"></line>' + dots + '</svg>';
  }

  function bangkokMinutes(timestamp) {
    const shifted = ((Number(timestamp) + 7 * 60 * 60 * 1000) % (24 * 60 * 60 * 1000) + (24 * 60 * 60 * 1000)) % (24 * 60 * 60 * 1000);
    return Math.floor(shifted / 60_000) + (shifted % 60_000) / 60_000;
  }

  function formatTimeOfDay(minutes) {
    const safe = Math.max(0, Math.min(1439, Math.round(Number(minutes) || 0)));
    return String(Math.floor(safe / 60)).padStart(2, "0") + ":" + String(safe % 60).padStart(2, "0");
  }

  function openShot(index) {
    const row = state.rows[index];
    if (!row || !elements.dialog) return;
    const bucket = bucketInfo(bucketFor(row.shot_ms));
    const delta = deltaInfo(row.shot_ms);
    const brew = Number.isFinite(Number(row.brew_counter)) ? "#" + Math.trunc(Number(row.brew_counter)) : "—";
    document.getElementById("dialogBrew").textContent = brew;
    document.getElementById("dialogTime").textContent = formatShot(row.shot_ms);
    document.getElementById("dialogRecorded").textContent = formatDateLabel(shotDate(row.created_at)) + " · " + formatClock(row.created_at);
    document.getElementById("dialogDelta").textContent = delta.text;
    document.getElementById("dialogAverage").textContent = formatShot(row.avg_ms);
    document.getElementById("dialogClass").textContent = bucket.name + " (" + bucket.label + ")";
    elements.dialog.showModal();
  }

  function showToast(message) {
    elements.toast.textContent = message;
    elements.toast.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => elements.toast.classList.remove("show"), 3200);
  }

  function setLiveStatus(status, stateName) {
    elements.liveStatus.textContent = status;
    elements.livePill.dataset.state = stateName;
  }

  function applyRealtimeMessage(message) {
    const result = applyRealtimeShot(state, message);
    if (!result.applied) {
      // One panel may have completed its HTTP read before the other. Even
      // when the first already has this shot, guard the other pending snapshot.
      if (result.reason === "duplicate") {
        const id = String(message.id).trim();
        if (!state.realtimeIds.includes(id)) {
          liveRevision += 1;
          state.realtimeIds = [id, ...state.realtimeIds].slice(0, 200);
        }
      }
      return;
    }
    liveRevision += 1;
    Object.assign(state, result.state);
    if (result.shotsChanged && shotPath(shotSelection) === shotDataKey) {
      renderShots();
      updateSelectedMetrics();
    } else if (!result.shotsChanged) {
      showToast("A new extraction was added to " + formatDateLabel(result.shotDate) + ".");
    }
    if (result.analysisChanged) {
      state.chartMode = actualChartMode(state.analysis);
      renderAnalysis();
      if (elements.analysisStatus?.dataset.state !== "error") {
        setAnalysisStatus(analysisNotice(state.analysis.points_omitted), state.analysis.points_omitted ? "notice" : "ready");
      }
    }
    syncControls();
  }

  function pushNavigation(href) {
    if (new URL(href, location.href).href !== location.href) history.pushState(null, "", href);
  }

  function navigateShots(selection) {
    const target = normalizeShotSelection(selection);
    pushNavigation(pageHref(target, null, "#shot-log"));
    selectAnalysis(null);
    selectShots(target);
  }

  function navigateDashboard(section) {
    pushNavigation(pageHref(shotSelection, null, "#" + section));
    selectAnalysis(null);
    document.getElementById(section)?.scrollIntoView?.();
  }

  function navigateAnalysis(selection, scroll = false) {
    const target = normalizeAnalysisSelection(selection);
    const retry = analysisDataKey === analysisPath(target) && elements.analysisStatus?.dataset.state === "error";
    pushNavigation(pageHref(shotSelection, target, "#analysis"));
    selectAnalysis(target);
    if (retry) loadAnalysis();
    if (scroll) document.getElementById("analysis")?.scrollIntoView?.();
  }

  function synchronizeLocation() {
    const url = new URL(location.href);
    selectShots(shotSelectionFromUrl(url));
    selectAnalysis(analysisSelectionFromUrl(url));
  }

  function handleNavigationClick(event) {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const link = event.target.closest?.(
      "a[data-analysis-open], a[data-shot-date], a[data-filter], #pagination a[href], a#analysisAll, a[data-chart-mode], "
      + 'a[data-dashboard-section], a[href="#overview"], a[href="#shot-log"], a[href="#top"]'
    );
    if (!link || !link.getAttribute("href") || link.hasAttribute("download")
      || (link.target && link.target !== "_self") || link.getAttribute("aria-disabled") === "true") return;
    const url = new URL(link.href, location.href);
    if (url.origin !== location.origin || url.pathname !== location.pathname) return;
    event.preventDefault();
    const fragment = link.getAttribute("href");
    const dashboard = link.dataset.dashboardSection
      || (["#overview", "#shot-log", "#top"].includes(fragment) ? fragment.slice(1) : "");
    const selection = analysisSelection || normalizeAnalysisSelection();
    if (link.dataset.analysisOpen !== undefined) navigateAnalysis(selection, true);
    else if (dashboard) navigateDashboard(dashboard);
    else if (link.id === "analysisAll") navigateAnalysis({ ...selection, all: true });
    else if (link.dataset.chartMode) navigateAnalysis({ ...selection, mode: link.dataset.chartMode });
    else if (link.dataset.shotDate) navigateShots({ ...shotSelection, date: link.dataset.shotDate, page: 1 });
    else if (link.dataset.filter) navigateShots({ ...shotSelection, filter: link.dataset.filter, page: 1 });
    else navigateShots({ ...shotSelection, page: url.searchParams.get("page") });
  }

  const realtime = createRealtimeController({
    socketFactory: () => {
      const protocol = location.protocol === "https:" ? "wss:" : "ws:";
      return new WebSocket(protocol + "//" + location.host + "/api/ws");
    },
    setStatus: setLiveStatus,
    refresh: (reason) => {
      needsShotReconcile = false;
      loadShots({ background: true });
      if (reason === "resume" && analysisSelection) {
        needsAnalysisReconcile = false;
        loadAnalysis({ background: true });
      }
    },
    onMessage: (event) => {
      if (event.data === "pong") return;
      try { applyRealtimeMessage(JSON.parse(event.data)); } catch {}
    },
    onEvent: ({ type }) => {
      elements.livePill.dataset.event = type;
      elements.livePill.title = "Realtime: " + type;
      if (["closed", "error", "timeout", "socket_factory_error"].includes(type)) {
        needsAnalysisReconcile = true;
        needsShotReconcile = true;
      } else if (type === "open" && document.visibilityState === "visible") {
        if (needsShotReconcile) {
          needsShotReconcile = false;
          loadShots({ background: true });
        }
        if (needsAnalysisReconcile) {
          needsAnalysisReconcile = false;
          if (analysisSelection) loadAnalysis({ background: true });
        }
      }
    },
    timers: window,
    isVisible: () => document.visibilityState === "visible",
    refreshOnStart: false,
  });

  if (!hydrateInitialState()) {
    const url = new URL(location.href);
    selectShots(shotSelectionFromUrl(url));
    selectAnalysis(analysisSelectionFromUrl(url));
  }
  document.addEventListener("click", handleNavigationClick);
  elements.shotDateForm?.addEventListener("submit", (event) => {
    event.preventDefault();
    navigateShots({ ...shotSelection, date: elements.date.value, page: 1 });
  });
  elements.analysisDateForm?.addEventListener("submit", (event) => {
    event.preventDefault();
    navigateAnalysis({
      start: elements.analysisStart.value,
      end: elements.analysisEnd.value,
      mode: analysisSelection?.mode,
    });
  });
  elements.table.addEventListener("click", (event) => {
    const row = event.target.closest("[data-row-index]");
    if (row) openShot(Number(row.dataset.rowIndex));
  });
  elements.table.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    const row = event.target.closest("[data-row-index]");
    if (row) {
      event.preventDefault();
      openShot(Number(row.dataset.rowIndex));
    }
  });
  elements.dialogClose.addEventListener("click", () => elements.dialog.close());
  elements.dialog.addEventListener("click", (event) => {
    if (event.target === elements.dialog) elements.dialog.close();
  });

  const sections = Array.from(document.querySelectorAll(".section-anchor"));
  const navLinks = Array.from(document.querySelectorAll("[data-nav]"));
  if ("IntersectionObserver" in window) {
    const observer = new IntersectionObserver((entries) => {
      const visible = entries.filter((entry) => entry.isIntersecting).sort((a, b) => b.intersectionRatio - a.intersectionRatio)[0];
      if (!visible) return;
      navLinks.forEach((link) => link.classList.toggle("active", link.dataset.nav === visible.target.id));
    }, { rootMargin: "-35% 0px -55%", threshold: [0, 0.2, 0.6] });
    sections.forEach((section) => observer.observe(section));
  }

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return;
    realtime.resume();
  });
  window.addEventListener("online", () => realtime.resume());
  window.addEventListener("popstate", synchronizeLocation);
  window.addEventListener("hashchange", () => {
    if (location.hash === "#analysis" && !analysisSelection) {
      selectAnalysis(analysisSelectionFromUrl(new URL(location.href)));
    } else if (analysisSelection && ["#overview", "#shot-log", "#top"].includes(location.hash)) {
      history.replaceState(null, "", pageHref(shotSelection, null, location.hash));
      selectAnalysis(null);
    }
  });
  window.addEventListener("pagehide", () => realtime.stop());
  window.addEventListener("pageshow", ({ persisted }) => {
    if (persisted) {
      synchronizeLocation();
      realtime.start();
      realtime.resume();
    }
  });
  realtime.start();
}

if (typeof document !== "undefined") clientApp();
