const PROMPTS = {
  standard: "Generate an SVG of a 4-bit thermometer-coded 3-turn octagonal LC DCO chip layout.",
  virtuoso: "Generate an virtuoso layout style SVG of a 4-bit thermometer-coded 3-turn octagonal LC DCO chip layout.",
};
const PROMPT_TEXT = PROMPTS.standard;
let activePromptKey = "standard";

const TIER_ORDER = ["S", "A", "B", "C", "D", "F"];
const PROVIDER_ORDER = ["OpenAI", "Google", "Anthropic", "China"];

const PROVIDER_DISPLAY_ORDER = {
  OpenAI: ["gpt-6-1-terra", "gpt-6-2-sol", "gpt-6-2-astra", "gpt-6-3-astra"],
  Google: ["gemini-3.5-flash-lite", "gemini-4-hydrogen-extra", "gemini-4-neon-extra", "gemini-4-carbon"],
  Anthropic: [
    "claude-opus-4-5", "claude-opus-4-7", "claude-opus-4-8", "claude-opus-5-5", "claude-opus-5-6", "claude-opus-5-6-virtuoso",
    "claude-fable-5", "claude-fable-5-1", "claude-fable-5-2", "claude-haiku-5-5", "claude-sonnet-5-5", "claude-sonnet-5-6"
  ],
  China: ["deepseek-v41f-1214", "minimax-m4", "qwen-4-max", "glm-5-4", "kimi-k31-pro", "kimi-k32-flash", "doubao-2-2-turbo"],
};

let MODELS = [];
let VOTES = {};       // modelId -> { up, down, score }
let MY_VOTES = {};    // modelId -> 1 | -1 | 0

// Blind PK (pairwise Bradley-Terry Elo, zero-login via pelican_vid cookie)
const PK_MIN_TOTAL_FOR_TIERS = 25;
let PK_RATINGS = {};  // modelId -> { elo, wins, losses, ties, matches, provisional }
let PK_TIER_MAP = {}; // modelId -> "S" | "A" | "B" | "C" | "D" | "F" (pyramid-capped Elo tiers)
let PK_TOTAL = 0;
let PK_MINE = 0;
let lbForceBlind = false;
const PK_HOLD_GUARD_MS = 300; // Same 300ms hold guard as Schematic Arena (chip-arena/src/battle.tsx)
const pkState = {
  leftId: null,
  rightId: null,
  reason: "",
  remaining: 0,
  loading: false,
  submitting: false,
  revealed: false,
  revealedAt: 0,
  shownAt: 0,
  pendingChoice: null,
  choice: null,
  exhausted: false,
  error: "",
};

function getPkRating(modelId) {
  return PK_RATINGS[modelId] || { elo: 1500, wins: 0, losses: 0, ties: 0, matches: 0, provisional: true };
}

function isPkTieringActive() {
  return PK_TOTAL >= PK_MIN_TOTAL_FOR_TIERS && MODELS.length > 0 && Object.keys(PK_TIER_MAP).length > 0;
}

// Compute percentage-skeleton S..F tiers from live Blind PK Elo:
// S tier is strictly at most 1 undisputed leader (#1 with >=5 battles, >=1700 Elo, AND >=25 Elo ahead of #2);
// otherwise S stays open and #1 battles #2 inside A tier. Remaining tiers scale smoothly by percentile.
function recomputePkTierMap() {
  PK_TIER_MAP = {};
  if (PK_TOTAL < PK_MIN_TOTAL_FOR_TIERS || !MODELS.length) return;

  const ranked = [...MODELS].sort((a, b) => {
    const ra = getPkRating(a.id);
    const rb = getPkRating(b.id);
    if (rb.elo !== ra.elo) return rb.elo - ra.elo;
    const sd = getVote(b.id).score - getVote(a.id).score;
    if (sd !== 0) return sd;
    return b.kb - a.kb;
  });

  const top = getPkRating(ranked[0].id);
  const second = ranked[1] ? getPkRating(ranked[1].id) : { elo: 1500 };
  const hasS = top.matches >= 5 && top.elo >= 1700 && (top.elo - second.elo) >= 25;

  if (hasS) PK_TIER_MAP[ranked[0].id] = "S";

  const rest = hasS ? ranked.slice(1) : ranked;
  const m = rest.length;
  const aEnd = hasS ? Math.round(m * 0.16) : Math.round(m * 0.19); // ~4 (or 5 when S open)
  const bEnd = Math.round(m * 0.42);                               // ~6
  const cEnd = Math.round(m * 0.62);                               // ~5
  const dEnd = Math.round(m * 0.81);                               // ~5 (F gets bottom ~19%)

  rest.forEach((model, i) => {
    if (i < aEnd) PK_TIER_MAP[model.id] = "A";
    else if (i < bEnd) PK_TIER_MAP[model.id] = "B";
    else if (i < cEnd) PK_TIER_MAP[model.id] = "C";
    else if (i < dEnd) PK_TIER_MAP[model.id] = "D";
    else PK_TIER_MAP[model.id] = "F";
  });
}

function pkPairKey(a, b) {
  return a < b ? `${a}|${b}` : `${b}|${a}`;
}

// Personal TierMaker ranking overrides (local-only board + fair 1-vote contribution to Community)
let MY_TIERS = {};    // modelId -> "S" | "A" | "B" | "C" | "D" | "F"
try {
  const saved = JSON.parse(localStorage.getItem("pelican-my-tiers") || "{}");
  if (saved && typeof saved === "object") {
    for (const [k, v] of Object.entries(saved)) {
      if (TIER_ORDER.includes(v)) MY_TIERS[k] = v;
    }
  }
} catch { /* ignore */ }
let tierMode = Object.keys(MY_TIERS).length ? "mine" : "community"; // "community" | "mine"
let draggingModelId = null;
let justDroppedId = null;

function saveMyTiers() {
  try {
    if (Object.keys(MY_TIERS).length) {
      localStorage.setItem("pelican-my-tiers", JSON.stringify(MY_TIERS));
    } else {
      localStorage.removeItem("pelican-my-tiers");
    }
  } catch { /* ignore */ }
}

function hasCustomTiers() {
  return Object.keys(MY_TIERS).length > 0;
}

function isMyRankingActive() {
  return state.view === "tier" && tierMode === "mine" && hasCustomTiers();
}

let state = {
  view: "pk",
  provider: "All",
  sort: "tier",
  activeIndex: -1,
  visibleList: [],
};

function getVote(modelId) {
  return VOTES[modelId] || { up: 0, down: 0, score: 0 };
}

function getMyVote(modelId) {
  return MY_VOTES[modelId] || 0;
}

// Votes move a model between tiers: every VOTES_PER_TIER net votes shifts it one tier
// from its starting tier (up for positive, down for negative), clamped to S..F.
const VOTES_PER_TIER = 25;

function tierShift(model) {
  return Math.trunc(getVote(model.id).score / VOTES_PER_TIER);
}

function effTier(model) {
  if (isPkTieringActive() && PK_TIER_MAP[model.id]) return PK_TIER_MAP[model.id];
  const base = TIER_ORDER.indexOf(model.tier);
  const idx = Math.max(0, Math.min(TIER_ORDER.length - 1, base - tierShift(model)));
  return TIER_ORDER[idx];
}

function displayTier(model) {
  if (isMyRankingActive() && MY_TIERS[model.id]) return MY_TIERS[model.id];
  return effTier(model);
}

function byScoreThenKb(a, b) {
  if (isPkTieringActive()) {
    const ed = getPkRating(b.id).elo - getPkRating(a.id).elo;
    if (ed !== 0) return ed;
  }
  const sd = getVote(b.id).score - getVote(a.id).score;
  return sd !== 0 ? sd : b.kb - a.kb;
}

function byTierThenScore(a, b) {
  const td = TIER_ORDER.indexOf(effTier(a)) - TIER_ORDER.indexOf(effTier(b));
  if (td !== 0) return td;
  return byScoreThenKb(a, b);
}

function moveBadgeHtml(model) {
  const comm = effTier(model);
  if (isMyRankingActive() && MY_TIERS[model.id] && MY_TIERS[model.id] !== comm) {
    const moved = TIER_ORDER.indexOf(comm) - TIER_ORDER.indexOf(MY_TIERS[model.id]);
    const up = moved > 0;
    return `<span class="tier-move is-mine ${up ? "is-up" : "is-down"}" title="Your pick (Community: ${comm})">${up ? "▲" : "▼"}${Math.abs(moved)}</span>`;
  }
  const moved = TIER_ORDER.indexOf(model.tier) - TIER_ORDER.indexOf(comm);
  if (!moved) return "";
  const up = moved > 0;
  return `<span class="tier-move ${up ? "is-up" : "is-down"}" title="Voted ${up ? "up" : "down"} from ${model.tier} tier">${up ? "▲" : "▼"}${Math.abs(moved)}</span>`;
}

// Re-render when a vote has pushed any model into a different tier.
function refreshTiers(force = false) {
  const changed = force || MODELS.some((m) => {
    const card = document.querySelector(`.card[data-id="${m.id}"]`);
    if (!card) return false;
    if (card.dataset.eff !== displayTier(m)) return true;
    return state.view === "provider" && card.dataset.rev !== String(isRevealed(m.id));
  });
  if (!changed) return;
  const openId = !lightbox.hidden && state.activeIndex >= 0 ? state.visibleList[state.activeIndex]?.id : null;
  renderHeroStack();
  if (state.view !== "pk") {
    renderGallery();
  } else if (!pkState.loading) {
    // Only refresh PK standings/counts in-place without touching active battle SVGs
    const totalEl = document.querySelector(".pk-head-meta");
    if (totalEl) totalEl.textContent = `${new Intl.NumberFormat("en").format(PK_TOTAL)} PK votes · Click to vote · Keys: ← / ↓ / → + Enter`;
    const boardEl = document.querySelector(".pk-board");
    if (boardEl) renderPkBoard(boardEl);
  }
  if (openId) {
    state.activeIndex = state.visibleList.findIndex((m) => m.id === openId);
    const m = state.visibleList[state.activeIndex];
    if (m) {
      const badge = document.getElementById("lb-tier");
      const dt = displayTier(m);
      badge.textContent = dt;
      badge.dataset.tier = dt;
    }
  }
}

// Blind voting: a model's name and lab stay hidden until this visitor has voted on it,
// unless they explicitly toggle "Reveal all" (view-only, casts zero votes).
// The vote itself is remembered by the server; REVEALED keeps a name visible after an un-vote.
const HIDDEN_NAME = "Vote to reveal";
let REVEALED = new Set();
try { REVEALED = new Set(JSON.parse(localStorage.getItem("pelican-revealed") || "[]")); } catch { /* ignore */ }
let revealAll = false;
try { revealAll = localStorage.getItem("pelican-reveal-all") === "1"; } catch { /* ignore */ }

function isRevealed(modelId) {
  return revealAll || getMyVote(modelId) !== 0 || REVEALED.has(modelId);
}

function syncRevealAllBtn() {
  document.querySelectorAll("[data-reveal-toggle]").forEach((btn) => {
    btn.classList.toggle("is-active", revealAll);
    btn.setAttribute("aria-pressed", String(revealAll));
    const lbl = btn.querySelector(".reveal-label");
    if (lbl) lbl.textContent = revealAll ? "Hide unvoted" : "Reveal all";
    btn.title = revealAll
      ? "Return to blind mode (hide models you have not voted on)"
      : "Show all model names without voting";
  });
}

function setRevealAll(next) {
  revealAll = Boolean(next);
  try { localStorage.setItem("pelican-reveal-all", revealAll ? "1" : "0"); } catch { /* ignore */ }
  syncRevealAllBtn();
  const openId = !lightbox.hidden && state.activeIndex >= 0 ? state.visibleList[state.activeIndex]?.id : null;
  renderHeroStack();
  if (state.view !== "pk") {
    renderGallery();
  } else if (!pkState.loading) {
    // Only refresh PK standings/counts in-place without touching active battle SVGs
    const totalEl = document.querySelector(".pk-head-meta");
    if (totalEl) totalEl.textContent = `${new Intl.NumberFormat("en").format(PK_TOTAL)} PK votes · Click to vote · Keys: ← / ↓ / → + Enter`;
    const boardEl = document.querySelector(".pk-board");
    if (boardEl) renderPkBoard(boardEl);
  }
  if (openId) {
    state.activeIndex = state.visibleList.findIndex((m) => m.id === openId);
    const cur = state.visibleList[state.activeIndex];
    if (cur) setLightboxIdentity(cur);
  }
}

function markRevealed(modelId) {
  if (REVEALED.has(modelId)) return;
  REVEALED.add(modelId);
  try { localStorage.setItem("pelican-revealed", JSON.stringify([...REVEALED])); } catch { /* ignore */ }
}

function shownName(model) {
  return isRevealed(model.id) ? model.name : HIDDEN_NAME;
}

function setLightboxIdentity(m) {
  const shown = !lbForceBlind && isRevealed(m.id);
  const nameEl = document.getElementById("lb-name");
  nameEl.textContent = lbForceBlind ? "Blind PK layout" : shownName(m);
  nameEl.classList.toggle("is-hidden-name", !shown);
  const tierBadge = document.getElementById("lb-tier");
  if (lbForceBlind) {
    tierBadge.textContent = "?";
    tierBadge.removeAttribute("data-tier");
  } else {
    const lbTier = displayTier(m);
    tierBadge.textContent = lbTier;
    tierBadge.dataset.tier = lbTier;
  }
  document.getElementById("lb-meta").textContent = shown
    ? `${m.provider} · ${m.kb} KB · ${m.w}×${m.h}`
    : `${m.w}×${m.h}`;
  // The file name gives the model away, so file links wait for the reveal too.
  document.getElementById("lb-raw").hidden = !shown;
  document.getElementById("lb-download").hidden = !shown;
  document.getElementById("lb-compare").hidden = lbForceBlind;
  document.getElementById("lb-votes").hidden = lbForceBlind;
  document.getElementById("lb-prev").hidden = lbForceBlind;
  document.getElementById("lb-next").hidden = lbForceBlind;
  lbImg.alt = shown ? `${m.name} LC-DCO layout` : "LC-DCO layout";
  // A note that names a lab would spoil the blind vote, so it waits as well.
  const leaks = /openai|google|anthropic|gpt|gemini|claude|qwen|kimi|glm|doubao|deepseek|minimax/i.test(m.note || "");
  document.getElementById("lb-note").textContent = lbForceBlind || (!shown && leaks) ? "" : m.note;
  document.getElementById("lb-tags").hidden = lbForceBlind;
}

function syncIdentity(model) {
  const shown = isRevealed(model.id);
  document.querySelectorAll(`[data-name-for="${model.id}"]`).forEach((el) => {
    el.textContent = shownName(model);
    el.title = shown ? model.name : "";
    el.classList.toggle("is-hidden-name", !shown);
  });
}

function formatNet(score) {
  if (score > 0) return `+${score}`;
  return String(score);
}

function syncVoteDisplays(modelId) {
  const v = getVote(modelId);
  const mine = getMyVote(modelId);
  const model = MODELS.find((m) => m.id === modelId);
  if (model) syncIdentity(model);

  // Sync all cards matching modelId
  document.querySelectorAll(`.card[data-id="${modelId}"]`).forEach((card) => {
    const upBtn = card.querySelector(".vote-up");
    const dnBtn = card.querySelector(".vote-down");
    const netEl = card.querySelector(".vote-net");
    if (upBtn) {
      upBtn.querySelector(".v-num").textContent = String(v.up);
      upBtn.classList.toggle("is-active", mine === 1);
      upBtn.setAttribute("aria-pressed", String(mine === 1));
    }
    if (dnBtn) {
      dnBtn.querySelector(".v-num").textContent = String(v.down);
      dnBtn.classList.toggle("is-active", mine === -1);
      dnBtn.setAttribute("aria-pressed", String(mine === -1));
    }
    if (netEl) {
      netEl.textContent = formatNet(v.score);
      netEl.classList.toggle("is-pos", v.score > 0);
      netEl.classList.toggle("is-neg", v.score < 0);
    }
  });

  // Sync lightbox if open on this model
  if (!lightbox.hidden && state.activeIndex >= 0) {
    const cur = state.visibleList[state.activeIndex];
    if (cur && cur.id === modelId) {
      updateVoteButtonPair(document.getElementById("lb-up"), document.getElementById("lb-down"), modelId);
      setLightboxIdentity(cur);
    }
  }

  updateVoteTotal();

}

function updateVoteTotal() {
  const el = document.getElementById("stat-votes");
  if (!el) return;
  const single = Object.values(VOTES).reduce((n, v) => n + (v.up || 0) + (v.down || 0), 0);
  el.textContent = new Intl.NumberFormat("en").format(single + PK_TOTAL);
}

function updateVoteButtonPair(upBtn, dnBtn, modelId) {
  const v = getVote(modelId);
  const mine = getMyVote(modelId);
  upBtn.querySelector(".v-num").textContent = String(v.up);
  upBtn.classList.toggle("is-active", mine === 1);
  upBtn.setAttribute("aria-pressed", String(mine === 1));
  dnBtn.querySelector(".v-num").textContent = String(v.down);
  dnBtn.classList.toggle("is-active", mine === -1);
  dnBtn.setAttribute("aria-pressed", String(mine === -1));
}

async function castVote(modelId, desired) {
  const prevVote = getMyVote(modelId);
  const prevCounts = { ...getVote(modelId) };
  const nextVote = desired === prevVote ? 0 : desired;

  // Optimistic update
  let up = prevCounts.up;
  let down = prevCounts.down;
  if (prevVote === 1) up = Math.max(0, up - 1);
  if (prevVote === -1) down = Math.max(0, down - 1);
  if (nextVote === 1) up += 1;
  if (nextVote === -1) down += 1;

  VOTES[modelId] = { up, down, score: up - down };
  MY_VOTES[modelId] = nextVote;
  syncVoteDisplays(modelId);
  refreshTiers();

  try {
    const resp = await fetch("/api/vote", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify({ modelId, vote: desired }),
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const data = await resp.json();
    VOTES[modelId] = { up: data.up, down: data.down, score: data.score };
    MY_VOTES[modelId] = data.myVote;
    if (data.myVote) markRevealed(modelId);
    syncVoteDisplays(modelId);
    refreshTiers();
  } catch {
    // Rollback on failure
    VOTES[modelId] = prevCounts;
    MY_VOTES[modelId] = prevVote;
    syncVoteDisplays(modelId);
    refreshTiers();
  }
}

async function setVoteForDrag(modelId, desired) {
  const cur = getMyVote(modelId);
  if (cur === desired) return { changed: false, vote: cur };
  await castVote(modelId, desired);
  return { changed: true, vote: getMyVote(modelId) };
}

async function handleTierDrop(modelId, targetTier) {
  const model = MODELS.find((m) => m.id === modelId);
  if (!model || !TIER_ORDER.includes(targetTier)) return;

  const prevShown = displayTier(model);
  const commTier = effTier(model);
  if (prevShown === targetTier && (tierMode === "mine" || !hasCustomTiers())) return;

  if (targetTier === commTier) {
    delete MY_TIERS[modelId];
  } else {
    MY_TIERS[modelId] = targetTier;
  }
  saveMyTiers();
  tierMode = hasCustomTiers() ? "mine" : "community";

  justDroppedId = modelId;
  renderGallery();
  setTimeout(() => {
    if (justDroppedId === modelId) justDroppedId = null;
  }, 450);

  const commIdx = TIER_ORDER.indexOf(commTier);
  const targetIdx = TIER_ORDER.indexOf(targetTier);
  const desiredVote = targetIdx < commIdx ? 1 : (targetIdx > commIdx ? -1 : 0);
  const { changed } = await setVoteForDrag(modelId, desiredVote);

  const label = isRevealed(modelId) ? model.name : "Layout";
  if (targetTier === commTier) {
    showToast(changed ? `${label} back to ${targetTier} · vote cleared` : `${label} back to ${targetTier} (Community)`);
  } else if (changed) {
    showToast(`${label} → ${targetTier} · counted ${desiredVote > 0 ? "+1" : "-1"} community vote`);
  } else {
    showToast(`${label} → ${targetTier} (your ranking)`);
  }
}

function resetMyTiers() {
  MY_TIERS = {};
  saveMyTiers();
  tierMode = "community";
  renderGallery();
  showToast("Reset to Community ranking");
}

async function loadVisitStats() {
  try {
    const utmSource = new URLSearchParams(location.search).get("utm_source") || "";
    const resp = await fetch("/api/hit", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify({
        path: location.pathname,
        referrer: document.referrer || "",
        utmSource,
      }),
    });
    if (!resp.ok) return;
    const stats = await resp.json();
    const fmt = (n) => new Intl.NumberFormat("en").format(Math.round(Number(n) || 0));
    const uvEl = document.getElementById("visitUniqueVisitors");
    const pvEl = document.getElementById("visitPageViews");
    const wrapEl = document.getElementById("visitStats");
    if (uvEl && pvEl && wrapEl) {
      uvEl.textContent = fmt(stats.uv);
      pvEl.textContent = fmt(stats.pv);
      wrapEl.hidden = false;
    }
  } catch {
    // Non-fatal
  }
}

const CACHE_KEYS = {
  models: "pelican-cache-models-v3",
  state: "pelican-cache-state-v1",
  pkPair: "pelican-cache-pkpair-v1",
};

function readCacheJson(key) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function writeCacheJson(key, val) {
  try {
    if (val == null) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(val));
  } catch { /* ignore */ }
}

function saveStateCache() {
  writeCacheJson(CACHE_KEYS.state, {
    votes: VOTES,
    mine: MY_VOTES,
    pk: { totalPkVotes: PK_TOTAL, myPkCount: PK_MINE, ratings: PK_RATINGS },
  });
}

async function loadVotes() {
  try {
    const resp = await fetch("/api/votes", { credentials: "same-origin" });
    if (!resp.ok) return;
    const data = await resp.json();
    if (data.votes) VOTES = data.votes;
    if (data.mine) MY_VOTES = data.mine;
    if (data.pk) {
      PK_TOTAL = Number(data.pk.totalPkVotes) || 0;
      PK_MINE = Number(data.pk.myPkCount) || 0;
      if (data.pk.ratings) PK_RATINGS = data.pk.ratings;
      recomputePkTierMap();
    }
    saveStateCache();
    Object.keys(MY_VOTES).forEach((id) => { if (MY_VOTES[id]) markRevealed(id); });
    MODELS.forEach((m) => syncVoteDisplays(m.id));
    updateVoteTotal();
    refreshTiers(true);
  } catch {
    // Non-fatal offline fallback
  }
}

function applyPkPayload(data) {
  if (!data) return;
  if (typeof data.totalPkVotes === "number") PK_TOTAL = data.totalPkVotes;
  if (typeof data.myPkCount === "number") PK_MINE = data.myPkCount;
  if (data.ratings) PK_RATINGS = data.ratings;
  recomputePkTierMap();
  saveStateCache();
  updateVoteTotal();
  renderHeroStack();
}

// In-memory SVG pre-decode cache + prepared next Blind PK battle (0ms transition)
const SVG_PRELOAD_CACHE = new Map(); // modelId -> Promise<HTMLImageElement>
let svgWarmStarted = false;
let pkPrefetched = null;      // { leftId, rightId, reason, remaining, exhausted, pairKey }
let pkPrefetchPromise = null; // in-flight prefetch Promise
let pkPrefetchSeq = 0;

function preloadModelSvg(modelId) {
  if (!modelId) return Promise.resolve(null);
  if (SVG_PRELOAD_CACHE.has(modelId)) return SVG_PRELOAD_CACHE.get(modelId);
  const p = new Promise((resolve) => {
    const img = new Image();
    img.decoding = "async";
    img.src = `/svgs/${modelId}.svg`;
    const done = () => resolve(img);
    if (typeof img.decode === "function") {
      img.decode().then(done).catch(done);
    } else {
      img.onload = done;
      img.onerror = done;
    }
  });
  SVG_PRELOAD_CACHE.set(modelId, p);
  return p;
}

function warmAllModelSvgsInBackground() {
  if (svgWarmStarted || !MODELS.length) return;
  svgWarmStarted = true;
  const queue = MODELS.map((m) => m.id).filter((id) => !SVG_PRELOAD_CACHE.has(id));
  let i = 0;
  const step = () => {
    const batch = queue.slice(i, i + 3);
    i += 3;
    if (!batch.length) return;
    Promise.all(batch.map(preloadModelSvg)).then(() => {
      if (i < queue.length) setTimeout(step, 120);
    });
  };
  setTimeout(step, 250);
}

function prefetchNextPkPair(excludePairKey = "") {
  const seq = ++pkPrefetchSeq;
  pkPrefetched = null;
  const qs = excludePairKey ? `?skip=${encodeURIComponent(excludePairKey)}` : "";
  pkPrefetchPromise = fetch(`/api/pk/next${qs}`, { credentials: "same-origin" })
    .then((r) => (r.ok ? r.json() : null))
    .then((data) => {
      if (!data || seq !== pkPrefetchSeq) return null;
      const entry = {
        exhausted: Boolean(data.exhausted),
        leftId: data.leftId || null,
        rightId: data.rightId || null,
        reason: data.reason || "",
        remaining: Number(data.remaining) || 0,
        pairKey: data.leftId && data.rightId ? pkPairKey(data.leftId, data.rightId) : "",
        data,
      };
      pkPrefetched = entry;
      if (entry.leftId) preloadModelSvg(entry.leftId);
      if (entry.rightId) preloadModelSvg(entry.rightId);
      return entry;
    })
    .catch(() => null)
    .finally(() => {
      if (seq === pkPrefetchSeq) pkPrefetchPromise = null;
    });
  return pkPrefetchPromise;
}

function activatePkPair(data) {
  applyPkPayload(data);
  pkState.exhausted = Boolean(data.exhausted);
  pkState.remaining = Number(data.remaining) || 0;
  pkState.leftId = data.leftId || null;
  pkState.rightId = data.rightId || null;
  pkState.reason = data.reason || "";
  pkState.loading = false;
  pkState.submitting = false;
  pkState.revealed = false;
  pkState.revealedAt = 0;
  pkState.shownAt = performance.now();
  pkState.pendingChoice = null;
  pkState.choice = null;
  pkState.error = "";
  if (pkState.leftId && pkState.rightId) {
    // Persist active unvoted pair so Cmd+R renders instantly at t=0ms with zero network wait
    writeCacheJson(CACHE_KEYS.pkPair, {
      leftId: pkState.leftId,
      rightId: pkState.rightId,
      reason: pkState.reason,
      remaining: pkState.remaining,
    });
    preloadModelSvg(pkState.leftId);
    preloadModelSvg(pkState.rightId);
    prefetchNextPkPair(pkPairKey(pkState.leftId, pkState.rightId));
    warmAllModelSvgsInBackground();
  } else if (pkState.exhausted) {
    writeCacheJson(CACHE_KEYS.pkPair, null);
  }
}

async function loadNextPkPair(skipKey = "") {
  if (pkState.loading) return;
  const curKey = pkState.leftId && pkState.rightId ? pkPairKey(pkState.leftId, pkState.rightId) : "";
  const avoidKey = skipKey || curKey;

  // Instant 0ms promotion from prepared next battle!
  if (pkPrefetched && (!avoidKey || pkPrefetched.pairKey !== avoidKey)) {
    const ready = pkPrefetched;
    pkPrefetched = null;
    activatePkPair(ready.data);
    if (state.view === "pk") renderGallery();
    return;
  }

  pkState.loading = true;
  pkState.submitting = false;
  pkState.revealed = false;
  pkState.pendingChoice = null;
  pkState.choice = null;
  pkState.error = "";

  // Reuse in-flight prefetch if one is already running and matches our exclusion
  if (pkPrefetchPromise) {
    const awaited = await pkPrefetchPromise;
    if (awaited && (!avoidKey || awaited.pairKey !== avoidKey)) {
      pkPrefetched = null;
      activatePkPair(awaited.data);
      if (state.view === "pk") renderGallery();
      return;
    }
  }

  if (state.view === "pk" && (!pkState.leftId || !pkState.rightId)) renderGallery();

  try {
    const qs = avoidKey ? `?skip=${encodeURIComponent(avoidKey)}` : "";
    const resp = await fetch(`/api/pk/next${qs}`, { credentials: "same-origin" });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const data = await resp.json();
    activatePkPair(data);
  } catch {
    pkState.loading = false;
    pkState.error = "Could not load next battle. Tap Retry.";
  } finally {
    pkState.loading = false;
    if (state.view === "pk") renderGallery();
  }
}

function pkChoiceButtonLabel(choice, selected) {
  if (choice === "left") return selected ? "← A selected (Enter)" : "← A is better";
  if (choice === "right") return selected ? "B selected (Enter) →" : "B is better →";
  return selected ? "Tie selected (Enter)" : "Tie";
}

function syncPkSelectionUI() {
  const pending = pkState.pendingChoice;
  document.querySelectorAll(".pk-card").forEach((card) => {
    const side = card.dataset.side;
    const isSel = pending === "tie" || pending === side;
    card.classList.toggle("is-selected", isSel);
  });
  document.querySelectorAll("[data-pk-choice]").forEach((btn) => {
    const c = btn.dataset.pkChoice;
    const isSel = pending === c;
    btn.classList.toggle("is-selected", isSel);
    btn.setAttribute("aria-pressed", String(isSel));
    btn.textContent = pkChoiceButtonLabel(c, isSel);
  });
}

// Keyboard arrows ONLY highlight; Enter confirms (never double-arrow auto-casts!).
function selectPkChoice(choice) {
  if (!pkState.leftId || !pkState.rightId || pkState.submitting || pkState.revealed) return;
  pkState.pendingChoice = choice;
  syncPkSelectionUI();
}

// Mouse / touch click on a vote button casts immediately in 1 click (matching Schematic Arena!)
function clickPkChoice(choice) {
  if (!pkState.leftId || !pkState.rightId || pkState.submitting || pkState.revealed) return;
  if (performance.now() - pkState.shownAt < 220) return; // Ignore stray double-click right after battle switch
  submitPkVote(choice);
}

function buildPkCardBarHtml(model, side) {
  const sideLetter = side === "left" ? "A" : "B";
  if (!pkState.revealed) {
    return `
      <div class="pk-card-title">
        <span class="pk-side-tag">${sideLetter}</span>
        <span>Layout ${sideLetter}</span>
      </div>
      <div class="pk-card-right">
        <span class="pk-provider-pill">Blind</span>
      </div>
    `;
  }
  const r = getPkRating(model.id);
  const dt = effTier(model);
  const won = pkState.choice === side;
  const tied = pkState.choice === "tie";
  return `
    <div class="pk-card-title">
      <span class="tier-badge" data-tier="${dt}">${dt}</span>
      <span title="${model.name}">${model.name}</span>
    </div>
    <div class="pk-card-right">
      ${won ? `<span class="pk-win-pill">Your pick</span>` : (tied ? `<span class="pk-provider-pill">Tie</span>` : "")}
      <span class="pk-elo-pill">Elo ${r.elo}</span>
      <span class="pk-provider-pill">${model.provider}</span>
    </div>
  `;
}

// Update Blind PK UI in-place on reveal so the two SVG <img> nodes are NEVER destroyed or re-parsed!
function updatePkRevealInPlace() {
  const leftM = MODELS.find((m) => m.id === pkState.leftId);
  const rightM = MODELS.find((m) => m.id === pkState.rightId);
  if (!leftM || !rightM) return renderGallery();

  const headTitle = document.querySelector(".pk-head-title");
  if (headTitle) {
    const battleNum = Math.max(1, PK_MINE);
    headTitle.innerHTML = `
      <span class="pk-round-pill">Battle #${battleNum}</span>
      <span>Revealed — click anywhere or press any key for next</span>
    `;
  }
  const headMeta = document.querySelector(".pk-head-meta");
  if (headMeta) {
    headMeta.textContent = `${new Intl.NumberFormat("en").format(PK_TOTAL)} PK votes · Click anywhere / any key → next`;
  }

  for (const [side, model] of [["left", leftM], ["right", rightM]]) {
    const card = document.querySelector(`.pk-card[data-side="${side}"]`);
    if (!card) return renderGallery();
    card.classList.remove("is-selected", "is-winner", "is-loser", "is-tie");
    if (pkState.choice === "tie") card.classList.add("is-tie");
    else if (pkState.choice === side) card.classList.add("is-winner");
    else card.classList.add("is-loser");
    const bar = card.querySelector(".pk-card-bar");
    if (bar) bar.innerHTML = buildPkCardBarHtml(model, side);
    const img = card.querySelector(".pk-media img");
    if (img) img.alt = model.name;
  }

  const actions = document.querySelector(".pk-actions");
  if (actions) {
    actions.innerHTML = `
      <button class="pk-vote-btn is-next-btn" type="button" id="pk-next-btn">Next Battle →</button>
      <button class="btn btn-outline" type="button" id="pk-cmp-btn">Compare PNG</button>
      <button class="btn btn-outline" type="button" id="pk-tier-btn">View Tier List</button>
    `;
    actions.querySelector("#pk-next-btn").addEventListener("click", (e) => { e.stopPropagation(); loadNextPkPair(); });
    actions.querySelector("#pk-cmp-btn").addEventListener("click", (e) => { e.stopPropagation(); openCompareIds([leftM.id, rightM.id], true); });
    actions.querySelector("#pk-tier-btn").addEventListener("click", (e) => { e.stopPropagation(); setView("tier"); });
  }

  const board = document.querySelector(".pk-board");
  if (board) renderPkBoard(board);
}

async function submitPkVote(choice) {
  if (!pkState.leftId || !pkState.rightId || pkState.submitting || pkState.revealed) return;
  const votedLeft = pkState.leftId;
  const votedRight = pkState.rightId;
  const curKey = pkPairKey(votedLeft, votedRight);

  // 0ms optimistic instant reveal (same instant feel as Schematic Arena!)
  pkState.pendingChoice = null;
  pkState.submitting = true;
  pkState.revealed = true;
  pkState.revealedAt = performance.now();
  pkState.choice = choice;
  PK_TOTAL += 1;
  PK_MINE += 1;
  markRevealed(votedLeft);
  markRevealed(votedRight);
  updateVoteTotal();
  // Immediately update cached next pair so a quick refresh right after voting shows the fresh next battle
  writeCacheJson(
    CACHE_KEYS.pkPair,
    pkPrefetched && pkPrefetched.pairKey !== curKey && pkPrefetched.leftId && pkPrefetched.rightId
      ? { leftId: pkPrefetched.leftId, rightId: pkPrefetched.rightId, reason: pkPrefetched.reason, remaining: pkPrefetched.remaining }
      : null
  );
  saveStateCache();
  if (state.view === "pk") updatePkRevealInPlace();

  // Ensure a fresh next battle is already preloaded while user views the reveal
  if (!pkPrefetched || pkPrefetched.pairKey === curKey) {
    prefetchNextPkPair(curKey);
  }

  try {
    const resp = await fetch("/api/pk/vote", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify({
        leftId: votedLeft,
        rightId: votedRight,
        choice,
      }),
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const data = await resp.json();
    applyPkPayload(data);
    pkState.remaining = Math.max(0, pkState.remaining - (data.recorded ? 1 : 0));
    // Refresh live Elo badges & standings in-place if still viewing this reveal
    if (state.view === "pk" && pkState.revealed && pkState.leftId === votedLeft && pkState.rightId === votedRight) {
      updatePkRevealInPlace();
    } else if (state.view === "pk") {
      const board = document.querySelector(".pk-board");
      if (board) renderPkBoard(board);
    }
  } catch {
    showToast("Vote failed to sync — please retry", true);
  } finally {
    pkState.submitting = false;
  }
}

function skipPkPair() {
  if (!pkState.leftId || !pkState.rightId || pkState.loading || pkState.submitting) return;
  loadNextPkPair(pkPairKey(pkState.leftId, pkState.rightId));
}

function setView(nextView) {
  if (!["pk", "tier", "provider", "grid"].includes(nextView)) return;
  state.view = nextView;
  document.querySelectorAll("[data-view]").forEach((b) => {
    b.classList.toggle("is-active", b.dataset.view === nextView);
  });
  renderGallery();
}

function renderPkBoard(board) {
  const played = MODELS.filter((m) => getPkRating(m.id).matches > 0).sort((a, b) => {
    const ra = getPkRating(a.id);
    const rb = getPkRating(b.id);
    if (rb.elo !== ra.elo) return rb.elo - ra.elo;
    return rb.matches - ra.matches;
  });

  board.innerHTML = `
    <div class="pk-board-head">
      <div>
        <div class="pk-board-title">Live Blind PK Standings</div>
        <div class="pk-board-sub">Bradley-Terry Elo · Swiss clashes &amp; new-model boost · S tier requires #1 with ≥1700 Elo &amp; +25 lead over #2</div>
      </div>
      <button class="btn btn-outline btn-sm" type="button" id="pk-board-tier-btn">Open Tier List →</button>
    </div>
  `;
  board.querySelector("#pk-board-tier-btn").addEventListener("click", () => setView("tier"));

  if (!played.length) {
    const empty = document.createElement("div");
    empty.className = "pk-empty-board";
    empty.textContent = "No Blind PK battles cast yet — pick A, Tie, or B above and press Enter to start the live Elo ladder.";
    board.appendChild(empty);
    return;
  }

  const tableWrap = document.createElement("div");
  tableWrap.className = "pk-table-wrap";
  const rowsHtml = played.map((m, i) => {
    const r = getPkRating(m.id);
    const t = effTier(m);
    const provTag = r.provisional ? `<span class="pk-prov-tag">New</span>` : "";
    const wlt = `${r.wins}-${r.losses}${r.ties ? `-${r.ties}` : ""}`;
    return `
      <tr data-model-id="${m.id}">
        <td class="num" style="text-align:left;width:36px">${i + 1}</td>
        <td style="width:44px"><span class="tier-badge" data-tier="${t}">${t}</span></td>
        <td><b>${m.name}</b> <span style="color:var(--muted);font-size:0.76rem">${m.provider}</span>${provTag}</td>
        <td class="num"><b>${r.elo}</b></td>
        <td class="num">${wlt}</td>
        <td class="num">${r.matches}</td>
      </tr>
    `;
  }).join("");
  tableWrap.innerHTML = `
    <table class="pk-table">
      <thead>
        <tr>
          <th>#</th>
          <th>Tier</th>
          <th>Model</th>
          <th class="num">Elo</th>
          <th class="num">W-L-T</th>
          <th class="num">Battles</th>
        </tr>
      </thead>
      <tbody>${rowsHtml}</tbody>
    </table>
  `;
  tableWrap.querySelectorAll("tbody tr").forEach((tr) => {
    tr.addEventListener("click", () => openLightbox(tr.dataset.modelId));
  });
  board.appendChild(tableWrap);
}

function renderPkView(gallery) {
  const wrap = document.createElement("div");
  wrap.className = "pk-wrap";

  if (!pkState.leftId && !pkState.exhausted && !pkState.loading && !pkState.error) {
    loadNextPkPair();
  }

  const head = document.createElement("div");
  head.className = "pk-head-bar";
  const battleNum = PK_MINE + (pkState.revealed ? 0 : 1);
  head.innerHTML = `
    <div class="pk-head-title">
      <span class="pk-round-pill">Battle #${Math.max(1, battleNum)}</span>
      <span>${pkState.revealed ? "Revealed — click anywhere or press any key for next" : "Which LC-DCO layout is better?"}</span>
    </div>
    <span class="pk-head-meta">${new Intl.NumberFormat("en").format(PK_TOTAL)} PK votes · Click to vote · Keys: ← / ↓ / → + Enter</span>
  `;
  wrap.appendChild(head);

  // While revealed, clicking anywhere in the battle stage (after 300ms hold guard) advances cleanly to the next battle!
  wrap.addEventListener("click", (e) => {
    if (!pkState.revealed) return;
    if (performance.now() - pkState.revealedAt < PK_HOLD_GUARD_MS) return;
    if (e.target.closest("#pk-cmp-btn, #pk-tier-btn, #pk-board-tier-btn, .pk-board")) return;
    loadNextPkPair();
  });

  if (pkState.error) {
    const errBox = document.createElement("div");
    errBox.className = "empty-note";
    errBox.innerHTML = `${pkState.error} <button class="inline-reveal-btn" type="button" id="pk-retry-btn">Retry</button>`;
    errBox.querySelector("#pk-retry-btn").addEventListener("click", () => loadNextPkPair());
    wrap.appendChild(errBox);
  } else if (pkState.exhausted) {
    const doneBox = document.createElement("div");
    doneBox.className = "empty-note";
    doneBox.innerHTML = `You have voted on all ${PK_MINE} unique model pairs! <button class="inline-reveal-btn" type="button" id="pk-go-tier">View Tier List →</button>`;
    doneBox.querySelector("#pk-go-tier").addEventListener("click", () => setView("tier"));
    wrap.appendChild(doneBox);
  } else if (pkState.loading || !pkState.leftId || !pkState.rightId) {
    const loadingBox = document.createElement("div");
    loadingBox.className = "empty-note";
    loadingBox.textContent = "Loading next blind matchup…";
    wrap.appendChild(loadingBox);
  } else {
    const leftM = MODELS.find((m) => m.id === pkState.leftId);
    const rightM = MODELS.find((m) => m.id === pkState.rightId);
    if (leftM && rightM) {
      state.visibleList = [leftM, rightM];
      const grid = document.createElement("div");
      grid.className = "pk-grid";

      const makePkCard = (model, side) => {
        const sideLetter = side === "left" ? "A" : "B";
        const card = document.createElement("article");
        card.className = "pk-card";
        card.dataset.id = model.id;
        card.dataset.side = side;

        if (pkState.revealed) {
          if (pkState.choice === "tie") card.classList.add("is-tie");
          else if (pkState.choice === side) card.classList.add("is-winner");
          else card.classList.add("is-loser");
        } else if (pkState.pendingChoice === "tie" || pkState.pendingChoice === side) {
          card.classList.add("is-selected");
        }

        const bar = document.createElement("div");
        bar.className = "pk-card-bar";
        bar.innerHTML = buildPkCardBarHtml(model, side);

        const media = document.createElement("div");
        media.className = "pk-media";
        media.style.background = model.bg;
        media.innerHTML = `
          <img src="/svgs/${model.id}.svg" alt="${pkState.revealed ? model.name : `Layout ${sideLetter}`}" draggable="false" decoding="async" fetchpriority="high">
          <span class="card-hover-hint">Zoom ↗</span>
        `;
        media.addEventListener("click", (e) => {
          if (pkState.revealed) return; // After reveal, clicking anywhere on stage advances to next battle
          e.stopPropagation();
          openLightbox(model.id, false, true);
        });

        card.appendChild(bar);
        card.appendChild(media);
        return card;
      };

      grid.appendChild(makePkCard(leftM, "left"));
      grid.appendChild(makePkCard(rightM, "right"));
      wrap.appendChild(grid);

      const actions = document.createElement("div");
      actions.className = "pk-actions";
      if (!pkState.revealed) {
        const p = pkState.pendingChoice;
        actions.innerHTML = `
          <button class="pk-vote-btn ${p === "left" ? "is-selected" : ""}" type="button" data-pk-choice="left" aria-pressed="${p === "left"}" ${pkState.submitting ? "disabled" : ""}>${pkChoiceButtonLabel("left", p === "left")}</button>
          <button class="pk-vote-btn is-tie-btn ${p === "tie" ? "is-selected" : ""}" type="button" data-pk-choice="tie" aria-pressed="${p === "tie"}" ${pkState.submitting ? "disabled" : ""}>${pkChoiceButtonLabel("tie", p === "tie")}</button>
          <button class="pk-vote-btn ${p === "right" ? "is-selected" : ""}" type="button" data-pk-choice="right" aria-pressed="${p === "right"}" ${pkState.submitting ? "disabled" : ""}>${pkChoiceButtonLabel("right", p === "right")}</button>
          <button class="pk-skip-btn" type="button" id="pk-skip-btn" ${pkState.submitting ? "disabled" : ""}>Skip</button>
        `;
        actions.querySelectorAll("[data-pk-choice]").forEach((btn) => {
          btn.addEventListener("click", (e) => {
            e.stopPropagation();
            clickPkChoice(btn.dataset.pkChoice);
          });
        });
        actions.querySelector("#pk-skip-btn").addEventListener("click", (e) => {
          e.stopPropagation();
          skipPkPair();
        });
      } else {
        actions.innerHTML = `
          <button class="pk-vote-btn is-next-btn" type="button" id="pk-next-btn">Next Battle →</button>
          <button class="btn btn-outline" type="button" id="pk-cmp-btn">Compare PNG</button>
          <button class="btn btn-outline" type="button" id="pk-tier-btn">View Tier List</button>
        `;
        actions.querySelector("#pk-next-btn").addEventListener("click", (e) => { e.stopPropagation(); loadNextPkPair(); });
        actions.querySelector("#pk-cmp-btn").addEventListener("click", (e) => { e.stopPropagation(); openCompareIds([leftM.id, rightM.id], true); });
        actions.querySelector("#pk-tier-btn").addEventListener("click", (e) => { e.stopPropagation(); setView("tier"); });
      }
      wrap.appendChild(actions);
    }
  }

  const board = document.createElement("div");
  board.className = "pk-board";
  renderPkBoard(board);
  wrap.appendChild(board);
  gallery.appendChild(wrap);
}

function createPanZoom(viewportEl, imgEl, onZoomChange) {
  const pz = {
    scale: 1,
    fitScale: 1,
    tx: 0,
    ty: 0,
    baseW: 1000,
    baseH: 1000,
    dragging: false,
    startX: 0,
    startY: 0,
    startTx: 0,
    startTy: 0,
    onPeerSync: null,
  };

  function apply(syncPeer = false) {
    const w = Math.round(pz.baseW * pz.scale);
    const h = Math.round(pz.baseH * pz.scale);
    imgEl.style.width = `${w}px`;
    imgEl.style.height = `${h}px`;
    imgEl.style.transform = `translate3d(${pz.tx}px, ${pz.ty}px, 0)`;
    if (onZoomChange) {
      const pct = Math.round((pz.scale / pz.fitScale) * 100);
      onZoomChange(Math.abs(pz.scale - pz.fitScale) < 0.005 ? "Fit" : `${pct}%`, pz.scale / pz.fitScale);
    }
    if (syncPeer && pz.onPeerSync) {
      pz.onPeerSync(pz.scale / pz.fitScale, pz.tx, pz.ty);
    }
  }

  function fit(w, h) {
    if (w && h) {
      pz.baseW = w;
      pz.baseH = h;
    }
    const rect = viewportEl.getBoundingClientRect();
    const pad = 28;
    const availW = Math.max(120, rect.width - pad * 2);
    const availH = Math.max(120, rect.height - pad * 2);
    pz.fitScale = Math.min(availW / pz.baseW, availH / pz.baseH);
    pz.scale = pz.fitScale;
    pz.tx = 0;
    pz.ty = 0;
    apply(false);
  }

  function setRelativeZoom(factor, syncPeer = true) {
    const clamped = Math.max(0.5, Math.min(10, factor));
    pz.scale = pz.fitScale * clamped;
    if (clamped <= 1.01) {
      pz.tx = 0;
      pz.ty = 0;
    }
    apply(syncPeer);
  }

  function setRelativeState(relScale, tx, ty) {
    const clamped = Math.max(0.5, Math.min(10, relScale));
    pz.scale = pz.fitScale * clamped;
    pz.tx = tx;
    pz.ty = ty;
    apply(false);
  }

  function stepZoom(mult, syncPeer = true) {
    setRelativeZoom((pz.scale / pz.fitScale) * mult, syncPeer);
  }

  viewportEl.addEventListener("wheel", (e) => {
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.18 : 1 / 1.18;
    const rect = viewportEl.getBoundingClientRect();
    const cx = e.clientX - rect.left - rect.width / 2;
    const cy = e.clientY - rect.top - rect.height / 2;
    const oldScale = pz.scale;
    const nextRel = Math.max(0.5, Math.min(10, (oldScale / pz.fitScale) * factor));
    const newScale = pz.fitScale * nextRel;
    const ratio = newScale / oldScale;
    pz.tx = cx - (cx - pz.tx) * ratio;
    pz.ty = cy - (cy - pz.ty) * ratio;
    pz.scale = newScale;
    apply(true);
  }, { passive: false });

  viewportEl.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    pz.dragging = true;
    pz.startX = e.clientX;
    pz.startY = e.clientY;
    pz.startTx = pz.tx;
    pz.startTy = pz.ty;
    viewportEl.classList.add("is-dragging");
    viewportEl.setPointerCapture(e.pointerId);
  });

  viewportEl.addEventListener("pointermove", (e) => {
    if (!pz.dragging) return;
    pz.tx = pz.startTx + (e.clientX - pz.startX);
    pz.ty = pz.startTy + (e.clientY - pz.startY);
    apply(true);
  });

  function endDrag() {
    pz.dragging = false;
    viewportEl.classList.remove("is-dragging");
  }
  viewportEl.addEventListener("pointerup", endDrag);
  viewportEl.addEventListener("pointercancel", endDrag);

  viewportEl.addEventListener("dblclick", () => {
    const rel = pz.scale / pz.fitScale;
    setRelativeZoom(rel < 1.8 ? 2.5 : 1, true);
  });

  function setPeerSync(fn) {
    pz.onPeerSync = fn;
  }

  return { fit, setRelativeZoom, setRelativeState, stepZoom, setPeerSync };
}

const THUMB_UP_SVG = `<svg class="v-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M7 10v12"/><path d="M15 5.88 14 10h5.83a2 2 0 0 1 1.92 2.56l-2.33 8A2 2 0 0 1 17.5 22H4a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2h2.76a2 2 0 0 0 1.79-1.11L12 2a3.13 3.13 0 0 1 3 3.88Z"/></svg>`;
const THUMB_DN_SVG = `<svg class="v-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M17 14V2"/><path d="M9 18.12 10 14H4.17a2 2 0 0 1-1.92-2.56l2.33-8A2 2 0 0 1 6.5 2H20a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-2.76a2 2 0 0 0-1.79 1.11L12 22a3.13 3.13 0 0 1-3-3.88Z"/></svg>`;

let cardSeq = 0;

function renderHeroStack() {
  const stack = document.getElementById("hero-stack");
  if (!stack) return;
  stack.innerHTML = "";
  const top = [...MODELS].sort(byTierThenScore).slice(0, 3);
  // DOM order is left, right, front: the best model sits in front.
  [top[1], top[2], top[0]].filter(Boolean).forEach((m) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "stack-card";
    btn.dataset.id = m.id;
    btn.style.background = m.bg;
    btn.setAttribute("aria-label", "Inspect layout");
    btn.innerHTML = `
      <img src="/svgs/${m.id}.svg" alt="">
      <span class="stack-label"><span class="tier-badge" data-tier="${effTier(m)}">${effTier(m)}</span><span data-name-for="${m.id}" class="${isRevealed(m.id) ? "" : "is-hidden-name"}">${shownName(m)}</span></span>
    `;
    btn.addEventListener("click", () => openLightbox(m.id));
    stack.appendChild(btn);
  });
}

function makeCard(model) {
  const v = getVote(model.id);
  const mine = getMyVote(model.id);
  const netCls = v.score > 0 ? "is-pos" : (v.score < 0 ? "is-neg" : "");
  const r = getPkRating(model.id);
  const hasPkElo = isPkTieringActive() && r.matches > 0;
  const dt = displayTier(model);
  const eloCls = (dt === "S" || dt === "A") ? "is-high" : ((dt === "D" || dt === "F") ? "is-low" : "");
  const rightMetricHtml = hasPkElo
    ? `<span class="card-elo ${eloCls}" title="Blind PK Elo ${r.elo} (${r.wins}W-${r.losses}L${r.ties ? `-${r.ties}T` : ""}) · Net votes: ${formatNet(v.score)}">Elo ${r.elo}</span>`
    : `<span class="vote-net ${netCls}" title="Net score">${formatNet(v.score)}</span>`;

  const el = document.createElement("article");
  el.className = "card";
  el.tabIndex = 0;
  el.dataset.id = model.id;
  el.dataset.eff = dt;
  el.dataset.rev = String(isRevealed(model.id));
  el.style.setProperty("--i", String(cardSeq++));
  el.innerHTML = `
    <div class="card-media" style="background:${model.bg}">
      <img src="/svgs/${model.id}.svg" alt="LC-DCO layout SVG" loading="lazy" draggable="false">
      <span class="tier-badge" data-tier="${dt}">${dt}</span>
      ${moveBadgeHtml(model)}
      <span class="card-hover-hint">Inspect ↗</span>
    </div>
    <div class="card-body">
      <div class="card-head">
        <span class="card-name ${isRevealed(model.id) ? "" : "is-hidden-name"}" data-name-for="${model.id}" title="${isRevealed(model.id) ? model.name : ""}">${shownName(model)}</span>
        <span class="card-kb">${model.kb} KB</span>
      </div>
      <div class="card-foot">
        <div class="vote-pill">
          <button class="vote-btn vote-up ${mine === 1 ? "is-active" : ""}" type="button" aria-label="Upvote" aria-pressed="${mine === 1}">
            ${THUMB_UP_SVG}<span class="v-num">${v.up}</span>
          </button>
          <button class="vote-btn vote-down ${mine === -1 ? "is-active" : ""}" type="button" aria-label="Downvote" aria-pressed="${mine === -1}">
            ${THUMB_DN_SVG}<span class="v-num">${v.down}</span>
          </button>
        </div>
        ${rightMetricHtml}
      </div>
    </div>
  `;

  el.querySelector(".vote-up").addEventListener("click", (e) => {
    e.stopPropagation();
    castVote(model.id, 1);
  });
  el.querySelector(".vote-down").addEventListener("click", (e) => {
    e.stopPropagation();
    castVote(model.id, -1);
  });
  el.querySelector(".card-foot").addEventListener("click", (e) => e.stopPropagation());

  el.addEventListener("click", () => openLightbox(model.id));
  el.addEventListener("keydown", (e) => {
    if (e.target === el && (e.key === "Enter" || e.key === " ")) {
      e.preventDefault();
      openLightbox(model.id);
    }
  });

  if (state.view === "tier") {
    el.draggable = true;
    el.classList.add("is-draggable");
    if (justDroppedId === model.id) el.classList.add("is-just-dropped");
    el.addEventListener("dragstart", (e) => {
      if (e.target.closest(".vote-btn, .card-foot")) {
        e.preventDefault();
        return;
      }
      draggingModelId = model.id;
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("text/plain", model.id);
      el.classList.add("is-dragging-card");
      document.getElementById("gallery")?.classList.add("is-dragging-any");
    });
    el.addEventListener("dragend", () => {
      draggingModelId = null;
      el.classList.remove("is-dragging-card");
      document.getElementById("gallery")?.classList.remove("is-dragging-any");
      document.querySelectorAll(".tier-row.is-drop-target").forEach((r) => r.classList.remove("is-drop-target"));
    });
  }
  return el;
}

function renderTierModeBar() {
  const bar = document.getElementById("tier-mode-bar");
  const copyTierBtn = document.getElementById("copy-tier-btn");
  const isTierView = state.view === "tier";
  const mineActive = isMyRankingActive();

  if (copyTierBtn) {
    copyTierBtn.hidden = !isTierView;
    const lbl = copyTierBtn.querySelector("span");
    if (lbl) lbl.textContent = mineActive ? "My Tier PNG" : "Tier PNG";
  }
  if (!bar) return;
  bar.hidden = !isTierView;
  if (!isTierView) return;

  const customCount = Object.keys(MY_TIERS).length;
  if (customCount === 0) {
    bar.className = "tier-mode-bar is-hint-only";
    bar.innerHTML = `<span class="tier-drag-hint">Drag any card between tiers to build your own ranking &amp; vote</span>`;
    return;
  }

  bar.className = "tier-mode-bar is-custom";
  bar.innerHTML = `
    <div class="tier-mode-left">
      <div class="segmented tier-mode-seg" role="tablist" aria-label="Tier ranking mode">
        <button class="seg-btn ${tierMode === "community" ? "is-active" : ""}" type="button" data-tier-mode="community">Community</button>
        <button class="seg-btn ${tierMode === "mine" ? "is-active" : ""}" type="button" data-tier-mode="mine">My Ranking <span class="mode-n">${customCount}</span></button>
      </div>
      <span class="tier-drag-hint">Dragging updates your board &amp; counts 1 community vote</span>
    </div>
    <button class="tier-reset-btn" id="tier-reset-btn" type="button" title="Reset your custom tier layout to Community consensus">Reset</button>
  `;
  bar.querySelectorAll("[data-tier-mode]").forEach((btn) => {
    btn.addEventListener("click", () => {
      tierMode = btn.dataset.tierMode;
      renderGallery();
    });
  });
  const resetBtn = bar.querySelector("#tier-reset-btn");
  if (resetBtn) resetBtn.addEventListener("click", resetMyTiers);
}

function filteredModels() {
  return state.provider === "All"
    ? [...MODELS]
    : MODELS.filter((m) => m.provider === state.provider && isRevealed(m.id));
}

function renderGallery() {
  const gallery = document.getElementById("gallery");
  gallery.innerHTML = "";
  cardSeq = 0;

  const isPk = state.view === "pk";
  const sortWrap = document.getElementById("sort-wrap");
  sortWrap.hidden = state.view !== "grid";
  const filtersEl = document.getElementById("provider-filters");
  if (filtersEl) filtersEl.hidden = isPk;
  const revealTop = document.getElementById("reveal-all-btn");
  if (revealTop) revealTop.hidden = isPk;
  const footActions = document.querySelector(".gallery-foot-actions");
  if (footActions) footActions.hidden = isPk;
  renderTierModeBar();

  if (isPk) {
    state.visibleList = [];
    renderPkView(gallery);
    return;
  }

  const list = filteredModels();
  state.visibleList = [];

  if (state.view === "tier") {
    for (const tier of TIER_ORDER) {
      const items = list.filter((m) => displayTier(m) === tier).sort(byScoreThenKb);
      const showEmpty = state.provider === "All" || tier === "S";
      if (!items.length && !showEmpty) continue;
      state.visibleList.push(...items);

      const row = document.createElement("div");
      row.className = "tier-row";

      const rail = document.createElement("div");
      rail.className = "tier-rail";
      row.dataset.tier = tier;
      rail.innerHTML = `<span class="tier-letter">${tier}</span><span class="tier-count">${items.length}</span>`;

      const cards = document.createElement("div");
      cards.className = `tier-cards is-tier-${tier.toLowerCase()}${items.length ? "" : " is-empty"}`;
      if (items.length) {
        items.forEach((m) => cards.appendChild(makeCard(m)));
      } else {
        const sEmpty = isPkTieringActive() && !isMyRankingActive()
          ? "Open — #1 needs ≥1700 Elo and a +25 lead over #2 to claim S tier"
          : "Open — drag a layout here for S tier";
        cards.innerHTML = `<span class="tier-empty">${tier === "S" ? sEmpty : `Drop a layout here for ${tier} tier`}</span>`;
      }

      row.addEventListener("dragover", (e) => {
        if (!draggingModelId) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "move";
        if (!row.classList.contains("is-drop-target")) {
          document.querySelectorAll(".tier-row.is-drop-target").forEach((r) => r.classList.remove("is-drop-target"));
          row.classList.add("is-drop-target");
        }
      });
      row.addEventListener("drop", (e) => {
        if (!draggingModelId) return;
        e.preventDefault();
        const droppedId = draggingModelId || e.dataTransfer.getData("text/plain");
        draggingModelId = null;
        document.getElementById("gallery")?.classList.remove("is-dragging-any");
        document.querySelectorAll(".tier-row.is-drop-target").forEach((r) => r.classList.remove("is-drop-target"));
        if (droppedId) handleTierDrop(droppedId, tier);
      });

      row.appendChild(rail);
      row.appendChild(cards);
      gallery.appendChild(row);
    }
  } else if (state.view === "provider") {
    const providers = state.provider === "All" ? PROVIDER_ORDER : [state.provider];
    for (const prov of providers) {
      const order = PROVIDER_DISPLAY_ORDER[prov] || [];
      const items = list
        .filter((m) => m.provider === prov && isRevealed(m.id))
        .sort((a, b) => {
          const ia = order.indexOf(a.id);
          const ib = order.indexOf(b.id);
          return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
        });
      if (!items.length) continue;
      state.visibleList.push(...items);

      const sec = document.createElement("div");
      sec.className = "provider-section";

      const rail = document.createElement("div");
      rail.className = "provider-rail";
      sec.dataset.provider = prov;
      rail.innerHTML = `<span>${prov}</span><span class="provider-count">${items.length}</span>`;

      const cards = document.createElement("div");
      const colsClass = items.length === 9 || items.length === 6 ? "cols-3" : "";
      cards.className = `provider-cards ${colsClass}`.trim();
      items.forEach((m) => cards.appendChild(makeCard(m)));

      sec.appendChild(rail);
      sec.appendChild(cards);
      gallery.appendChild(sec);
    }
    const hidden = list.filter((m) => !isRevealed(m.id)).sort(byTierThenScore);
    if (hidden.length) {
      state.visibleList.push(...hidden);
      const sec = document.createElement("div");
      sec.className = "provider-section";
      sec.dataset.provider = "Hidden";
      const rail = document.createElement("div");
      rail.className = "provider-rail";
      rail.innerHTML = `<span>Not revealed yet</span><span class="provider-count">${hidden.length}</span>`;
      const cards = document.createElement("div");
      cards.className = "provider-cards";
      hidden.forEach((m) => cards.appendChild(makeCard(m)));
      sec.appendChild(rail);
      sec.appendChild(cards);
      gallery.appendChild(sec);
    }
  } else {
    const sorted = [...list].sort((a, b) => {
      if (state.sort === "votes") {
        const va = getVote(a.id);
        const vb = getVote(b.id);
        if (vb.score !== va.score) return vb.score - va.score;
        if (vb.up !== va.up) return vb.up - va.up;
      }
      if (state.sort === "kb-desc") return b.kb - a.kb;
      if (state.sort === "name") return a.name.localeCompare(b.name);
      return byTierThenScore(a, b);
    });
    state.visibleList = sorted;

    const grid = document.createElement("div");
    grid.className = "flat-grid";
    sorted.forEach((m) => grid.appendChild(makeCard(m)));
    gallery.appendChild(grid);
  }

  if (!gallery.children.length || !state.visibleList.length) {
    gallery.innerHTML = `<p class="empty-note">No ${state.provider} layouts revealed yet. Vote on a layout to reveal which model drew it, or click <button class="inline-reveal-btn" type="button">Reveal all</button> without voting.</p>`;
    const inlineBtn = gallery.querySelector(".inline-reveal-btn");
    if (inlineBtn) inlineBtn.addEventListener("click", () => setRevealAll(true));
  }
}

// Lightbox Inspector
const lightbox = document.getElementById("lightbox");
const lbImg = document.getElementById("lb-img");
const lbViewport = document.getElementById("lb-viewport");
const lbZoomVal = document.getElementById("lb-zoom-val");
const lbPZ = createPanZoom(lbViewport, lbImg, (label) => { lbZoomVal.textContent = label; });

function openLightbox(modelId, updateHash = true, forceBlind = false) {
  lbForceBlind = Boolean(forceBlind);
  const pool = state.visibleList.length ? state.visibleList : MODELS;
  let idx = pool.findIndex((m) => m.id === modelId);
  if (idx === -1) {
    state.visibleList = [...MODELS];
    idx = MODELS.findIndex((m) => m.id === modelId);
  }
  if (idx === -1) return;
  state.activeIndex = idx;
  const m = state.visibleList[idx];

  document.getElementById("lb-raw").href = `/svgs/${m.id}.svg`;
  const dl = document.getElementById("lb-download");
  dl.href = `/svgs/${m.id}.svg`;
  dl.download = `${m.id}.svg`;
  document.getElementById("lb-note").textContent = m.note;

  updateVoteButtonPair(document.getElementById("lb-up"), document.getElementById("lb-down"), m.id);

  const tagsEl = document.getElementById("lb-tags");
  tagsEl.innerHTML = "";
  (m.tags || []).forEach((t) => {
    const s = document.createElement("span");
    s.className = "tag-pill";
    s.textContent = t;
    tagsEl.appendChild(s);
  });

  lbImg.src = `/svgs/${m.id}.svg`;
  setLightboxIdentity(m);

  lightbox.hidden = false;
  document.body.style.overflow = "hidden";
  requestAnimationFrame(() => lbPZ.fit(m.w, m.h));

  if (updateHash && !lbForceBlind) history.replaceState(null, "", `#model=${m.id}`);
}

function closeLightbox() {
  lbForceBlind = false;
  lightbox.hidden = true;
  document.body.style.overflow = "";
  if (location.hash.startsWith("#model=")) history.replaceState(null, "", location.pathname);
}

function stepLightbox(delta) {
  if (lightbox.hidden || !state.visibleList.length) return;
  const next = (state.activeIndex + delta + state.visibleList.length) % state.visibleList.length;
  openLightbox(state.visibleList[next].id);
}

async function init() {
  const hash = location.hash;
  const startInPk = !["#tier", "#provider", "#grid"].includes(hash);

  // Instant t=0ms hydration from localStorage cache (stale-while-revalidate) so Cmd+R paints in <50ms!
  const cachedModels = readCacheJson(CACHE_KEYS.models);
  const cachedState = readCacheJson(CACHE_KEYS.state);
  const cachedPair = startInPk ? readCacheJson(CACHE_KEYS.pkPair) : null;
  let hydratedInstant = false;

  if (Array.isArray(cachedModels) && cachedModels.length > 0) {
    MODELS = cachedModels;
    if (cachedState) {
      if (cachedState.votes) VOTES = cachedState.votes;
      if (cachedState.mine) MY_VOTES = cachedState.mine;
      if (cachedState.pk) {
        PK_TOTAL = Number(cachedState.pk.totalPkVotes) || 0;
        PK_MINE = Number(cachedState.pk.myPkCount) || 0;
        if (cachedState.pk.ratings) PK_RATINGS = cachedState.pk.ratings;
        recomputePkTierMap();
      }
      Object.keys(MY_VOTES).forEach((id) => { if (MY_VOTES[id]) markRevealed(id); });
      updateVoteTotal();
    }
    if (
      cachedPair &&
      MODELS.some((m) => m.id === cachedPair.leftId) &&
      MODELS.some((m) => m.id === cachedPair.rightId) &&
      cachedPair.leftId !== cachedPair.rightId
    ) {
      pkState.leftId = cachedPair.leftId;
      pkState.rightId = cachedPair.rightId;
      pkState.reason = cachedPair.reason || "";
      pkState.remaining = Number(cachedPair.remaining) || 0;
      pkState.shownAt = performance.now();
    }
    hydratedInstant = true;
  }

  // Wire up controls once; if not hydrated from cache yet, fetch models + first PK in parallel first
  const modelsReq = fetch("/models.json").then((r) => (r.ok ? r.json() : null)).catch(() => null);
  const needFirstPk = startInPk && (!pkState.leftId || !pkState.rightId);
  const firstPkReq = needFirstPk
    ? fetch("/api/pk/next", { credentials: "same-origin" }).then((r) => (r.ok ? r.json() : null)).catch(() => null)
    : Promise.resolve(null);

  if (!hydratedInstant) {
    const [modelsData, firstPkData] = await Promise.all([modelsReq, firstPkReq]);
    if (Array.isArray(modelsData)) {
      MODELS = modelsData;
      writeCacheJson(CACHE_KEYS.models, modelsData);
    }
    if (firstPkData) activatePkPair(firstPkData);
  } else {
    // Revalidate models.json quietly in background without blocking first paint!
    modelsReq.then((fresh) => {
      if (Array.isArray(fresh) && fresh.length > 0) {
        const changed = fresh.length !== MODELS.length || fresh.some((m, i) => m.id !== MODELS[i]?.id || m.tier !== MODELS[i]?.tier);
        MODELS = fresh;
        writeCacheJson(CACHE_KEYS.models, fresh);
        if (changed) {
          recomputePkTierMap();
          if (state.view !== "pk") renderGallery();
        }
      }
    });
    if (needFirstPk) {
      firstPkReq.then((firstPkData) => {
        if (firstPkData && !pkState.leftId) {
          activatePkPair(firstPkData);
          if (state.view === "pk") renderGallery();
        }
      });
    } else if (pkState.leftId && pkState.rightId) {
      prefetchNextPkPair(pkPairKey(pkState.leftId, pkState.rightId));
      warmAllModelSvgsInBackground();
    }
  }

  // Prompt variant switcher (Standard / Virtuoso) + Copy Prompt
  const promptTextEl = document.getElementById("prompt-text");
  document.querySelectorAll("[data-prompt-key]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const key = btn.dataset.promptKey;
      if (!PROMPTS[key]) return;
      activePromptKey = key;
      document.querySelectorAll("[data-prompt-key]").forEach((b) => {
        const active = b === btn;
        b.classList.toggle("is-active", active);
        b.setAttribute("aria-selected", String(active));
      });
      if (promptTextEl) promptTextEl.textContent = PROMPTS[key];
    });
  });

  document.getElementById("copy-prompt-btn").addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    const lbl = btn.querySelector(".copy-prompt-label") || btn;
    btn.blur();
    const text = PROMPTS[activePromptKey] || PROMPT_TEXT;
    try {
      await navigator.clipboard.writeText(text);
      lbl.textContent = "Copied ✓";
      setTimeout(() => { lbl.textContent = "Copy Prompt"; }, 1400);
    } catch {
      lbl.textContent = "Copy Prompt";
    }
  });

  // View switch (scoped strictly to [data-view] so modal & tier-mode segmented controls stay independent)
  document.querySelectorAll("[data-view]").forEach((btn) => {
    btn.addEventListener("click", () => setView(btn.dataset.view));
  });

  // Clear tier-row drop highlight if cursor leaves gallery rows during a drag
  document.addEventListener("dragover", (e) => {
    if (draggingModelId && !e.target.closest(".tier-row")) {
      document.querySelectorAll(".tier-row.is-drop-target").forEach((r) => r.classList.remove("is-drop-target"));
    }
  });

  // Provider filters
  document.querySelectorAll(".chip").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.provider = btn.dataset.provider;
      document.querySelectorAll(".chip").forEach((b) => b.classList.toggle("is-active", b === btn));
      renderGallery();
    });
  });

  // Sort
  document.getElementById("sort-select").addEventListener("change", (e) => {
    state.sort = e.target.value;
    renderGallery();
  });

  // Reveal all (view-only toggle, casts zero votes; synced across top & bottom buttons)
  document.querySelectorAll("[data-reveal-toggle]").forEach((btn) => {
    btn.addEventListener("click", () => setRevealAll(!revealAll));
  });
  syncRevealAllBtn();

  // Lightbox buttons + voting
  document.getElementById("lb-compare").addEventListener("click", () => {
    const cur = state.visibleList[state.activeIndex];
    if (!cur) return;
    closeLightbox();
    openCompareForModel(cur.id);
  });
  document.getElementById("lb-copy-png").addEventListener("click", async (e) => {
    const cur = state.visibleList[state.activeIndex];
    if (!cur) return;
    const btn = e.currentTarget;
    const prev = btn.textContent;
    btn.textContent = "Copying…";
    const ok = await copyModelPng(cur);
    btn.textContent = ok ? "Copied PNG ✓" : "Copy failed";
    setTimeout(() => { btn.textContent = prev; }, 1600);
  });
  document.getElementById("lb-close").addEventListener("click", closeLightbox);
  document.getElementById("lb-prev").addEventListener("click", () => stepLightbox(-1));
  document.getElementById("lb-next").addEventListener("click", () => stepLightbox(1));
  document.getElementById("lb-zoom-in").addEventListener("click", () => lbPZ.stepZoom(1.35));
  document.getElementById("lb-zoom-out").addEventListener("click", () => lbPZ.stepZoom(1 / 1.35));
  document.getElementById("lb-zoom-fit").addEventListener("click", () => lbPZ.setRelativeZoom(1));
  document.getElementById("lb-zoom-200").addEventListener("click", () => lbPZ.setRelativeZoom(2));
  document.getElementById("lb-zoom-400").addEventListener("click", () => lbPZ.setRelativeZoom(4));
  document.getElementById("lb-up").addEventListener("click", () => {
    const cur = state.visibleList[state.activeIndex];
    if (cur) castVote(cur.id, 1);
  });
  document.getElementById("lb-down").addEventListener("click", () => {
    const cur = state.visibleList[state.activeIndex];
    if (cur) castVote(cur.id, -1);
  });
  // Open live Tier List PNG WYSIWYG preview modal
  const copyTierBtn = document.getElementById("copy-tier-btn");
  if (copyTierBtn) {
    copyTierBtn.addEventListener("click", () => openTierModal());
  }

  // Open Compare modal from top toolbar (defaults to active provider family or Anthropic)
  document.getElementById("open-compare-btn").addEventListener("click", () => {
    const fam = PROVIDER_ORDER.includes(state.provider) ? state.provider : "Anthropic";
    openCompareFamily(fam, 2);
  });

  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (!ctxMenu.hidden) { closeCtxMenu(); return; }
      if (tierModal && !tierModal.hidden) { closeTierModal(); return; }
      if (!cmpModal.hidden) { closeCompare(); return; }
      if (!lightbox.hidden) { closeLightbox(); return; }
      if (state.view === "pk" && pkState.pendingChoice) {
        pkState.pendingChoice = null;
        syncPkSelectionUI();
      }
    } else if (!lightbox.hidden) {
      if (e.key === "ArrowLeft" && !lbForceBlind) stepLightbox(-1);
      else if (e.key === "ArrowRight" && !lbForceBlind) stepLightbox(1);
      else if (e.key === "0") lbPZ.setRelativeZoom(1);
      else if (e.key === "+" || e.key === "=") lbPZ.stepZoom(1.35);
      else if (e.key === "-") lbPZ.stepZoom(1 / 1.35);
    } else if (
      state.view === "pk" &&
      cmpModal.hidden &&
      (!tierModal || tierModal.hidden) &&
      !["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement?.tagName)
    ) {
      if (pkState.revealed) {
        // Same as Schematic Arena (battle-keys.ts): after 300ms hold guard, any non-modifier key moves to next battle!
        const ignored = e.repeat || e.metaKey || e.ctrlKey || e.altKey ||
          ["Shift", "Control", "Alt", "Meta", "Tab", "CapsLock", "Escape"].includes(e.key) ||
          /^F\d+$/.test(e.key);
        if (!ignored && performance.now() - pkState.revealedAt >= PK_HOLD_GUARD_MS) {
          e.preventDefault();
          loadNextPkPair();
        }
      } else if (!pkState.loading && !pkState.submitting && !pkState.exhausted && pkState.leftId) {
        if (e.key === "ArrowLeft" || e.key === "1") { e.preventDefault(); selectPkChoice("left"); }
        else if (e.key === "ArrowDown" || e.key === "2") { e.preventDefault(); selectPkChoice("tie"); }
        else if (e.key === "ArrowRight" || e.key === "3") { e.preventDefault(); selectPkChoice("right"); }
        else if ((e.key === "Enter" || e.key === " ") && !e.repeat && pkState.pendingChoice) {
          e.preventDefault();
          submitPkVote(pkState.pendingChoice);
        }
        else if (e.key === "s" || e.key === "S") { e.preventDefault(); skipPkPair(); }
      }
    }
  });

  window.addEventListener("resize", () => {
    if (!lightbox.hidden && state.activeIndex >= 0) {
      const m = state.visibleList[state.activeIndex];
      lbPZ.fit(m.w, m.h);
    }
  });

  setupCompareModal();
  setupTierModal();
  setupImageContextMenu();

  if (hash === "#tier" || hash === "#provider" || hash === "#grid" || hash === "#pk") {
    setView(hash.slice(1));
  } else {
    renderGallery();
  }
  renderHeroStack();
  loadVotes();
  // Defer analytics write so it NEVER competes with initial paint or single-threaded DO reads!
  setTimeout(() => loadVisitStats(), 1200);

  if (hash.startsWith("#model=")) {
    openLightbox(hash.slice(7), false);
  } else if (hash.startsWith("#compare=")) {
    const ids = hash.slice(9).split(",").filter((id) => MODELS.some((m) => m.id === id));
    if (ids.length >= 2 && ids.length <= 4) {
      openCompareIds(ids, false);
    } else {
      history.replaceState(null, "", location.pathname);
    }
  }
}

// Crisp SVG -> high-res PNG renderer, clipboard copy, and right-click context menu
const ctxMenu = document.getElementById("img-ctx-menu");
const siteToast = document.getElementById("site-toast");
let toastTimer = null;

function showToast(msg, isError = false) {
  if (!siteToast) return;
  siteToast.textContent = msg;
  siteToast.classList.toggle("is-error", isError);
  siteToast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { siteToast.hidden = true; }, 2200);
}

function pngFilename(model, forceBlind = false) {
  return (!forceBlind && isRevealed(model.id)) ? `${model.id}.png` : "chip-pelican-layout.png";
}

function loadSvgImage(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("Failed to load SVG"));
    img.src = url;
  });
}

async function renderModelPngBlob(model) {
  const url = `/svgs/${model.id}.svg`;
  const img = await loadSvgImage(url);
  const natW = img.naturalWidth || model.w || 1200;
  const natH = img.naturalHeight || model.h || 1000;
  const maxEdge = 2400;
  const baseMax = Math.max(natW, natH);
  const scale = baseMax < 1200 ? Math.min(2, maxEdge / baseMax) : Math.min(1.6, maxEdge / baseMax);
  const outW = Math.max(1, Math.round(natW * scale));
  const outH = Math.max(1, Math.round(natH * scale));

  // Set explicit target dimensions before drawing so vector rasterizes cleanly at outW x outH
  img.width = outW;
  img.height = outH;

  const canvas = document.createElement("canvas");
  canvas.width = outW;
  canvas.height = outH;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = model.bg || "#0b1220";
  ctx.fillRect(0, 0, outW, outH);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(img, 0, 0, outW, outH);

  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error("PNG encoding failed"));
    }, "image/png");
  });
}

async function copyModelPng(model) {
  if (!navigator.clipboard || typeof ClipboardItem === "undefined") {
    showToast("Clipboard PNG not supported in this browser — try Save PNG", true);
    return false;
  }
  const pngPromise = renderModelPngBlob(model);
  try {
    // Pass Promise<Blob> directly inside ClipboardItem to preserve Safari & Chrome user gesture!
    await navigator.clipboard.write([new ClipboardItem({ "image/png": pngPromise })]);
    showToast("Copied PNG to clipboard");
    return true;
  } catch (err) {
    try {
      const blob = await pngPromise;
      await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
      showToast("Copied PNG to clipboard");
      return true;
    } catch {
      showToast("Could not copy PNG — try Save PNG instead", true);
      return false;
    }
  }
}

async function downloadModelPng(model, forceBlind = false) {
  try {
    const blob = await renderModelPngBlob(model);
    const objUrl = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = objUrl;
    const fname = pngFilename(model, forceBlind);
    a.download = fname;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(objUrl), 5000);
    showToast(`Saved ${fname}`);
  } catch {
    showToast("Failed to export PNG", true);
  }
}

async function openModelPngTab(model) {
  const win = window.open("", "_blank");
  try {
    const blob = await renderModelPngBlob(model);
    const objUrl = URL.createObjectURL(blob);
    if (win) {
      win.location.replace(objUrl);
    } else {
      window.open(objUrl, "_blank", "noopener");
    }
  } catch {
    if (win) win.close();
    showToast("Failed to open PNG", true);
  }
}

function closeCtxMenu() {
  if (ctxMenu) ctxMenu.hidden = true;
}

const CTX_ICONS = {
  copy: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>`,
  download: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>`,
  openTab: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>`,
  zoom: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/><line x1="11" y1="8" x2="11" y2="14"/><line x1="8" y1="11" x2="14" y2="11"/></svg>`,
  compare: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="7.5" height="16" rx="1.6"/><rect x="13.5" y="4" width="7.5" height="16" rx="1.6"/></svg>`,
  code: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/></svg>`,
};

// =========================================================================
// Compare Collage Modal (2-up / 3-up / 2x2 WYSIWYG, Family-First, No Tiers)
// =========================================================================
const cmpModal = document.getElementById("compare-modal");
const cmpPreviewImg = document.getElementById("cmp-preview-img");
const cmpDock = document.getElementById("cmp-dock");
const cmpLoading = document.getElementById("cmp-loading");

const cmpState = {
  count: 2,          // 2 | 3 | 4 (2x2)
  ids: [],           // array of length count
  family: "Anthropic",
  blob: null,
  blobUrl: "",
  renderSeq: 0,
};

const FAMILY_PRESETS = {
  Anthropic: {
    2: ["claude-opus-5-5", "claude-opus-5-6"],
    3: ["claude-fable-5-2", "claude-opus-5-6", "claude-sonnet-5-6"],
    4: ["claude-opus-5-5", "claude-opus-5-6", "claude-sonnet-5-5", "claude-sonnet-5-6"],
  },
  OpenAI: {
    2: ["gpt-6-2-astra", "gpt-6-3-astra"],
    3: ["gpt-6-2-sol", "gpt-6-2-astra", "gpt-6-3-astra"],
    4: ["gpt-6-1-terra", "gpt-6-2-sol", "gpt-6-2-astra", "gpt-6-3-astra"],
  },
  Google: {
    2: ["gemini-4-neon-extra", "gemini-4-carbon"],
    3: ["gemini-4-hydrogen-extra", "gemini-4-neon-extra", "gemini-4-carbon"],
    4: ["gemini-3.5-flash-lite", "gemini-4-hydrogen-extra", "gemini-4-neon-extra", "gemini-4-carbon"],
  },
  China: {
    2: ["kimi-k31-pro", "kimi-k32-flash"],
    3: ["minimax-m4", "qwen-4-max", "kimi-k32-flash"],
    4: ["deepseek-v41f-1214", "minimax-m4", "qwen-4-max", "kimi-k32-flash"],
  },
};

const SAME_FAMILY_PARTNER = {
  "claude-opus-5-6-virtuoso": "claude-opus-5-6",
  "claude-opus-5-6": "claude-opus-5-6-virtuoso",
  "claude-opus-5-5": "claude-opus-5-6",
  "claude-sonnet-5-6": "claude-sonnet-5-5",
  "claude-sonnet-5-5": "claude-sonnet-5-6",
  "claude-fable-5-2": "claude-fable-5-1",
  "claude-fable-5-1": "claude-fable-5-2",
  "claude-fable-5": "claude-fable-5-2",
  "claude-opus-4-8": "claude-opus-5-6",
  "claude-opus-4-7": "claude-opus-5-6",
  "claude-opus-4-5": "claude-opus-5-6",
  "claude-haiku-5-5": "claude-sonnet-5-6",
  "gpt-6-3-astra": "gpt-6-2-astra",
  "gpt-6-2-astra": "gpt-6-3-astra",
  "gpt-6-2-sol": "gpt-6-3-astra",
  "gpt-6-1-terra": "gpt-6-3-astra",
  "gemini-4-carbon": "gemini-4-neon-extra",
  "gemini-4-neon-extra": "gemini-4-carbon",
  "gemini-4-hydrogen-extra": "gemini-4-carbon",
  "gemini-3.5-flash-lite": "gemini-4-carbon",
  "kimi-k32-flash": "kimi-k31-pro",
  "kimi-k31-pro": "kimi-k32-flash",
  "minimax-m4": "qwen-4-max",
  "qwen-4-max": "minimax-m4",
  "deepseek-v41f-1214": "kimi-k32-flash",
  "glm-5-4": "kimi-k32-flash",
  "doubao-2-2-turbo": "kimi-k32-flash",
};

function getFamilyModels(prov) {
  const order = PROVIDER_DISPLAY_ORDER[prov] || [];
  return MODELS
    .filter((m) => m.provider === prov)
    .sort((a, b) => {
      const ia = order.indexOf(a.id);
      const ib = order.indexOf(b.id);
      return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
    });
}

function getFamilyPresetIds(prov, count) {
  const preset = FAMILY_PRESETS[prov]?.[count];
  if (preset) {
    const valid = preset.filter((id) => MODELS.some((m) => m.id === id));
    if (valid.length === count) return valid;
  }
  const famModels = getFamilyModels(prov);
  const picked = famModels.slice(-count).map((m) => m.id);
  for (const m of MODELS) {
    if (picked.length >= count) break;
    if (!picked.includes(m.id)) picked.push(m.id);
  }
  return picked.slice(0, count);
}

function detectCommonFamily(ids) {
  const provs = new Set(ids.map((id) => MODELS.find((m) => m.id === id)?.provider).filter(Boolean));
  return provs.size === 1 ? [...provs][0] : "Custom";
}

function syncCompareBarUI() {
  document.querySelectorAll("[data-cmp-count]").forEach((btn) => {
    btn.classList.toggle("is-active", Number(btn.dataset.cmpCount) === cmpState.count);
  });
  cmpState.family = detectCommonFamily(cmpState.ids);
}

function buildModelSelectOptions(sel, currentId) {
  sel.innerHTML = "";
  for (const prov of PROVIDER_ORDER) {
    const groupModels = getFamilyModels(prov);
    if (!groupModels.length) continue;
    const og = document.createElement("optgroup");
    og.label = prov;
    groupModels.forEach((m) => {
      const opt = document.createElement("option");
      opt.value = m.id;
      opt.textContent = m.name; // Pure model name, NO tier letters!
      og.appendChild(opt);
    });
    sel.appendChild(og);
  }
  sel.value = currentId;
}

function moveSlot(idx, dir) {
  const n = cmpState.count;
  const cols = n === 4 ? 2 : n;
  const rows = n === 4 ? 2 : 1;
  const r = Math.floor(idx / cols);
  const c = idx % cols;
  let nr = r;
  let nc = c;
  if (dir === "left") nc -= 1;
  else if (dir === "right") nc += 1;
  else if (dir === "up") nr -= 1;
  else if (dir === "down") nr += 1;
  if (nr < 0 || nr >= rows || nc < 0 || nc >= cols) return;
  const targetIdx = nr * cols + nc;
  if (targetIdx < 0 || targetIdx >= n) return;
  [cmpState.ids[idx], cmpState.ids[targetIdx]] = [cmpState.ids[targetIdx], cmpState.ids[idx]];
  renderComparePreview(true);
}

function swapSlots(fromIdx, toIdx) {
  if (fromIdx === toIdx || fromIdx < 0 || toIdx < 0 || fromIdx >= cmpState.ids.length || toIdx >= cmpState.ids.length) return;
  [cmpState.ids[fromIdx], cmpState.ids[toIdx]] = [cmpState.ids[toIdx], cmpState.ids[fromIdx]];
  renderComparePreview(true);
}

function renderCompareDock() {
  if (!cmpDock) return;
  cmpDock.innerHTML = "";
  const n = cmpState.count;
  cmpDock.className = `cmp-dock is-${n}up`;

  const makeSlotEl = (idx) => {
    const wrap = document.createElement("div");
    wrap.className = "cmp-dock-slot";
    wrap.draggable = true;
    wrap.dataset.idx = String(idx);

    const sel = document.createElement("select");
    sel.className = "cmp-slot-select";
    sel.setAttribute("aria-label", `Model ${idx + 1}`);
    buildModelSelectOptions(sel, cmpState.ids[idx]);
    sel.addEventListener("change", () => {
      cmpState.ids[idx] = sel.value;
      renderComparePreview(true);
    });
    sel.addEventListener("mousedown", (e) => e.stopPropagation());
    wrap.appendChild(sel);

    wrap.addEventListener("dragstart", (e) => {
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("text/plain", String(idx));
    });
    wrap.addEventListener("dragover", (e) => {
      e.preventDefault();
      wrap.classList.add("is-drag-over");
    });
    wrap.addEventListener("dragleave", () => wrap.classList.remove("is-drag-over"));
    wrap.addEventListener("drop", (e) => {
      e.preventDefault();
      wrap.classList.remove("is-drag-over");
      const fromIdx = Number(e.dataTransfer.getData("text/plain"));
      if (!Number.isNaN(fromIdx)) swapSlots(fromIdx, idx);
    });
    return wrap;
  };

  const makeSwapBtn = (i, j, vertical = false) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `cmp-swap-between${vertical ? " is-vert" : ""}`;
    btn.textContent = vertical ? "⇅" : "⇄";
    btn.title = vertical ? "Swap top and bottom" : "Swap left and right";
    btn.setAttribute("aria-label", btn.title);
    btn.addEventListener("click", () => swapSlots(i, j));
    return btn;
  };

  if (n === 2) {
    cmpDock.append(makeSlotEl(0), makeSwapBtn(0, 1), makeSlotEl(1));
  } else if (n === 3) {
    cmpDock.append(makeSlotEl(0), makeSwapBtn(0, 1), makeSlotEl(1), makeSwapBtn(1, 2), makeSlotEl(2));
  } else {
    // 2x2: Row 1 [0] ⇄ [1], Middle ⇅ / spacer / ⇅, Row 2 [2] ⇄ [3]
    const spacer = document.createElement("div");
    spacer.className = "cmp-swap-spacer";
    cmpDock.append(
      makeSlotEl(0), makeSwapBtn(0, 1), makeSlotEl(1),
      makeSwapBtn(0, 2, true), spacer, makeSwapBtn(1, 3, true),
      makeSlotEl(2), makeSwapBtn(2, 3), makeSlotEl(3)
    );
  }
}

async function renderComparePreview(updateHash = true) {
  const models = cmpState.ids.map((id) => MODELS.find((m) => m.id === id)).filter(Boolean);
  if (models.length < 2) return;

  syncCompareBarUI();
  renderCompareDock();
  if (updateHash) history.replaceState(null, "", `#compare=${cmpState.ids.join(",")}`);

  const seq = ++cmpState.renderSeq;
  cmpState.blob = null;
  cmpPreviewImg.classList.add("is-loading");
  cmpLoading.hidden = false;

  try {
    const res = await renderCompareCollage(models, cmpState.count);
    if (seq !== cmpState.renderSeq) return;
    if (cmpState.blobUrl) URL.revokeObjectURL(cmpState.blobUrl);
    cmpState.blob = res.blob;
    cmpState.blobUrl = URL.createObjectURL(res.blob);
    cmpPreviewImg.src = cmpState.blobUrl;
    cmpPreviewImg.alt = `${models.map((m) => m.name).join(" vs ")} LC-DCO layout comparison`;
  } catch {
    if (seq === cmpState.renderSeq) showToast("Failed to render comparison", true);
  } finally {
    if (seq === cmpState.renderSeq) {
      cmpPreviewImg.classList.remove("is-loading");
      cmpLoading.hidden = true;
    }
  }
}

function openCompareIds(ids, updateHash = true) {
  if (!MODELS.length) return;
  const clean = ids.filter((id) => MODELS.some((m) => m.id === id)).slice(0, 4);
  if (clean.length < 2) return openCompareFamily("Anthropic", 2, updateHash);
  cmpState.count = clean.length;
  cmpState.ids = clean;
  cmpModal.hidden = false;
  document.body.style.overflow = "hidden";
  renderComparePreview(updateHash);
}

function openCompareFamily(prov, count = cmpState.count, updateHash = true) {
  if (!MODELS.length) return;
  const c = [2, 3, 4].includes(count) ? count : 2;
  cmpState.count = c;
  cmpState.ids = getFamilyPresetIds(prov, c);
  cmpModal.hidden = false;
  document.body.style.overflow = "hidden";
  renderComparePreview(updateHash);
}

function openCompareForModel(modelId) {
  const m = MODELS.find((x) => x.id === modelId);
  if (!m) return openCompareFamily("Anthropic", 2);
  const partnerId = SAME_FAMILY_PARTNER[m.id];
  const famModels = getFamilyModels(m.provider);
  const other = (partnerId && MODELS.some((x) => x.id === partnerId))
    ? partnerId
    : (famModels.find((x) => x.id !== m.id)?.id || MODELS.find((x) => x.id !== m.id)?.id);
  // Put older/predecessor on left and newer/selected on right if partner comes earlier in family order
  const order = PROVIDER_DISPLAY_ORDER[m.provider] || [];
  const iCur = order.indexOf(m.id);
  const iOther = order.indexOf(other);
  const pair = (iOther !== -1 && iCur !== -1 && iOther < iCur) ? [other, m.id] : [m.id, other];
  openCompareIds(pair, true);
}

function setCompareCount(nextCount) {
  if (![2, 3, 4].includes(nextCount) || nextCount === cmpState.count) return;
  const curFamily = detectCommonFamily(cmpState.ids);
  if (curFamily !== "Custom" && FAMILY_PRESETS[curFamily]?.[nextCount]) {
    // Use crisp canonical family evolution when all current slots belong to one family
    cmpState.count = nextCount;
    cmpState.ids = getFamilyPresetIds(curFamily, nextCount);
  } else if (nextCount < cmpState.ids.length) {
    cmpState.count = nextCount;
    cmpState.ids = cmpState.ids.slice(0, nextCount);
  } else {
    cmpState.count = nextCount;
    const baseProv = MODELS.find((m) => m.id === cmpState.ids[0])?.provider || "Anthropic";
    const pool = [...getFamilyModels(baseProv), ...MODELS];
    for (const m of pool) {
      if (cmpState.ids.length >= nextCount) break;
      if (!cmpState.ids.includes(m.id)) cmpState.ids.push(m.id);
    }
  }
  renderComparePreview(true);
}

function closeCompare() {
  cmpModal.hidden = true;
  document.body.style.overflow = "";
  if (location.hash.startsWith("#compare=")) history.replaceState(null, "", location.pathname);
}

function drawRoundedRectPath(ctx, x, y, w, h, r) {
  const rr = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

async function renderCompareCollage(models, count) {
  const imgs = await Promise.all(models.map((m) => loadSvgImage(`/svgs/${m.id}.svg`)));
  const nats = imgs.map((img, i) => {
    const w = img.naturalWidth || models[i].w || 1200;
    const h = img.naturalHeight || models[i].h || 1000;
    return { w, h, ar: w / h };
  });

  const bgCanvas = "#ffffff";
  const fgTitle = "#0f172a";
  const fgMuted = "#64748b";
  const borderCol = "#d8e0ec";
  const headerBg = "#f8fafc";

  const pad = 40;
  const gap = count === 3 ? 26 : 30;
  const rowGap = 30;
  const headerH = count === 2 ? 74 : 68;
  const innerPad = 10;
  const footerH = 54;
  const W = count === 3 ? 2700 : 2400;

  let H = 0;
  const placements = []; // { x, y, cardW, cardH, imgX, imgY, imgW, imgH, drawW, drawH, model, img }

  if (count === 4) {
    // Crisp aligned 2x2 grid: uniform column width, each row sized cleanly to fit both SVGs without clipping
    const cardW = Math.floor((W - pad * 2 - gap) / 2);
    const boxW = cardW - innerPad * 2;
    const rowIndices = [[0, 1], [2, 3]];
    let curY = pad;

    for (const rIdxs of rowIndices) {
      const avgAr = (nats[rIdxs[0]].ar + nats[rIdxs[1]].ar) / 2;
      const boxH = Math.max(760, Math.min(1040, Math.round(boxW / Math.max(0.88, Math.min(1.38, avgAr)))));
      const cardH = headerH + boxH + innerPad * 2;

      rIdxs.forEach((mi, col) => {
        const x = pad + col * (cardW + gap);
        const nat = nats[mi];
        const scale = Math.min(boxW / nat.w, boxH / nat.h);
        const drawW = Math.round(nat.w * scale);
        const drawH = Math.round(nat.h * scale);
        const imgX = x + innerPad + Math.round((boxW - drawW) / 2);
        const imgY = curY + headerH + innerPad + Math.round((boxH - drawH) / 2);
        placements.push({ x, y: curY, cardW, cardH, imgX, imgY, drawW, drawH, model: models[mi], img: imgs[mi] });
      });
      curY += cardH + rowGap;
    }
    H = curY - rowGap + pad + footerH;
  } else {
    // 2-up or 3-up single row: exact equal height & aspect-matched widths, zero letterboxing
    const availW = W - pad * 2 - gap * (count - 1) - innerPad * 2 * count;
    const sumAr = nats.reduce((s, x) => s + x.ar, 0);
    const maxImgH = count === 2 ? 1320 : 1080;
    const imgH = Math.min(maxImgH, Math.round(availW / sumAr));
    const cardWs = nats.map((nat) => Math.round(imgH * nat.ar) + innerPad * 2);
    const totalW = cardWs.reduce((s, w) => s + w, 0) + gap * (count - 1);
    let curX = Math.round((W - totalW) / 2);
    const cardH = headerH + imgH + innerPad * 2;

    models.forEach((model, i) => {
      const cardW = cardWs[i];
      const drawW = cardW - innerPad * 2;
      placements.push({
        x: curX,
        y: pad,
        cardW,
        cardH,
        imgX: curX + innerPad,
        imgY: pad + headerH + innerPad,
        drawW,
        drawH: imgH,
        model,
        img: imgs[i],
      });
      curX += cardW + gap;
    });
    H = pad * 2 + cardH + footerH;
  }

  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext("2d");

  ctx.fillStyle = bgCanvas;
  ctx.fillRect(0, 0, W, H);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";

  const radius = 16;
  const boxes = [];

  for (const p of placements) {
    p.img.width = p.drawW;
    p.img.height = p.drawH;

    ctx.save();
    drawRoundedRectPath(ctx, p.x, p.y, p.cardW, p.cardH, radius);
    ctx.fillStyle = p.model.bg || "#0b1220";
    ctx.fill();
    ctx.clip();

    // Clean top title strip — pure centered model name, ZERO tier badges!
    ctx.fillStyle = headerBg;
    ctx.fillRect(p.x, p.y, p.cardW, headerH);
    ctx.fillStyle = borderCol;
    ctx.fillRect(p.x, p.y + headerH - 1.5, p.cardW, 1.5);

    const label = p.model.name;
    let fontSize = count === 2 ? 34 : 30;
    ctx.font = `700 ${fontSize}px "Geist", -apple-system, BlinkMacSystemFont, "Helvetica Neue", sans-serif`;
    const maxTitleW = p.cardW - 44;
    while (ctx.measureText(label).width > maxTitleW && fontSize > 20) {
      fontSize -= 2;
      ctx.font = `700 ${fontSize}px "Geist", -apple-system, BlinkMacSystemFont, "Helvetica Neue", sans-serif`;
    }
    ctx.fillStyle = fgTitle;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(label, p.x + p.cardW / 2, p.y + headerH / 2 + 1);

    ctx.drawImage(p.img, p.imgX, p.imgY, p.drawW, p.drawH);
    ctx.restore();

    drawRoundedRectPath(ctx, p.x, p.y, p.cardW, p.cardH, radius);
    ctx.lineWidth = 2;
    ctx.strokeStyle = borderCol;
    ctx.stroke();

    boxes.push({ x: p.x, y: p.y, w: p.cardW, h: p.cardH });
  }

  // Subtle footer strip aligned to outer card bounds
  const minX = Math.min(...boxes.map((b) => b.x));
  const maxX = Math.max(...boxes.map((b) => b.x + b.w));
  const fy = H - pad - Math.round(footerH / 2) + 12;
  ctx.font = `500 20px "Geist Mono", ui-monospace, SFMono-Regular, Menlo, monospace`;
  ctx.fillStyle = fgMuted;
  ctx.textBaseline = "middle";
  ctx.textAlign = "left";
  const footerPrompt = models.every((m) => m.id.endsWith("-virtuoso")) ? PROMPTS.virtuoso : PROMPT_TEXT;
  ctx.fillText(`"${footerPrompt}"`, minX + 4, fy);
  ctx.font = `650 20px "Geist Mono", ui-monospace, SFMono-Regular, Menlo, monospace`;
  ctx.textAlign = "right";
  ctx.fillText("pelican.tokenzhang.com", maxX - 4, fy);

  const blob = await new Promise((resolve, reject) => {
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("Comparison PNG encoding failed"))), "image/png");
  });

  return { blob, width: W, height: H, boxes };
}

async function copyComparePng() {
  const models = cmpState.ids.map((id) => MODELS.find((m) => m.id === id)).filter(Boolean);
  if (models.length < 2) return false;
  if (!navigator.clipboard || typeof ClipboardItem === "undefined") {
    showToast("Clipboard PNG not supported — try Save PNG", true);
    return false;
  }
  const pngSource = cmpState.blob
    ? Promise.resolve(cmpState.blob)
    : renderCompareCollage(models, cmpState.count).then((r) => r.blob);
  try {
    await navigator.clipboard.write([new ClipboardItem({ "image/png": cmpState.blob || pngSource })]);
    showToast("Copied PNG to clipboard");
    return true;
  } catch {
    try {
      const blob = await pngSource;
      await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
      showToast("Copied PNG to clipboard");
      return true;
    } catch {
      showToast("Could not copy PNG — try Save PNG instead", true);
      return false;
    }
  }
}

async function downloadComparePng() {
  const models = cmpState.ids.map((id) => MODELS.find((m) => m.id === id)).filter(Boolean);
  if (models.length < 2) return;
  try {
    const blob = cmpState.blob || (await renderCompareCollage(models, cmpState.count)).blob;
    const objUrl = URL.createObjectURL(blob);
    const fname = cmpState.family !== "Custom" && cmpState.count >= 3
      ? `chip-pelican-${cmpState.family.toLowerCase()}-${cmpState.count}up.png`
      : `${cmpState.ids.join("-vs-")}.png`;
    const a = document.createElement("a");
    a.href = objUrl;
    a.download = fname;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(objUrl), 5000);
    showToast(`Saved ${fname}`);
  } catch {
    showToast("Failed to export PNG", true);
  }
}

// =========================================================================
// 1-Click Live Tier List PNG Exporter (Monotonic Pyramid, Zero Letterbox)
// =========================================================================
const TIER_LIST_SPEC = {
  S: { color: "#10b981", fg: "#ffffff", targetH: 720, hdrH: 62 },
  A: { color: "#3b82f6", fg: "#ffffff", targetH: 590, hdrH: 56 },
  B: { color: "#eab308", fg: "#12161e", targetH: 460, hdrH: 52 },
  C: { color: "#f97316", fg: "#ffffff", targetH: 390, hdrH: 48 },
  D: { color: "#ef4444", fg: "#ffffff", targetH: 330, hdrH: 44 },
  F: { color: "#991b1b", fg: "#ffffff", targetH: 250, hdrH: 40 },
};

async function renderTierListPngBlob() {
  const activeList = filteredModels();
  const list = activeList.length ? activeList : [...MODELS];

  // Load all SVGs in parallel (mostly browser-cached)
  const imgEntries = await Promise.all(
    list.map(async (m) => {
      const img = await loadSvgImage(`/svgs/${m.id}.svg`);
      const w = img.naturalWidth || m.w || 1200;
      const h = img.naturalHeight || m.h || 1000;
      return [m.id, { img, w, h, ar: w / h }];
    })
  );
  const imgMap = new Map(imgEntries);

  const W = 2800;
  const pad = 28;
  const badgeW = 136;
  const gap = 14;
  const rowGap = 16;
  const subGap = 12;
  const rowPad = 12;
  const padIn = 6;
  const innerX = pad + badgeW + 14;
  const availW = W - innerX - pad - rowPad;
  const footerH = 48;

  const layoutSubrow = (subModels, targetImgH, hdrH) => {
    const items = subModels.map((m) => ({ m, ...imgMap.get(m.id) }));
    const n = items.length;
    const sumAr = items.reduce((s, x) => s + x.ar, 0);
    const maxHFit = (availW - (n - 1) * gap - 2 * n * padIn) / sumAr;
    let imgH = Math.min(targetImgH, maxHFit);
    let tiles = items.map((x) => ({
      ...x,
      cw: Math.max(190, Math.round(x.ar * imgH) + 2 * padIn),
    }));
    const totalW = tiles.reduce((s, t) => s + t.cw, 0) + (n - 1) * gap;
    if (totalW > availW) {
      const scale = (availW - (n - 1) * gap - 2 * n * padIn) / tiles.reduce((s, t) => s + (t.cw - 2 * padIn), 0);
      imgH *= scale;
      tiles = tiles.map((t) => ({
        ...t,
        cw: Math.round((t.cw - 2 * padIn) * scale) + 2 * padIn,
      }));
    }
    const tileH = Math.round(imgH) + hdrH + 2 * padIn;
    return { tileH, imgH: Math.round(imgH), tiles };
  };

  const mineActive = isMyRankingActive();
  const rowLayouts = [];
  for (const tier of TIER_ORDER) {
    const spec = TIER_LIST_SPEC[tier];
    const items = list.filter((m) => displayTier(m) === tier).sort(byScoreThenKb);
    if (!items.length && tier !== "S") continue;
    if (!items.length) {
      rowLayouts.push({ tier, spec, rh: 120, subrows: [] });
      continue;
    }
    const chunks = items.length > 9
      ? Array.from({ length: Math.ceil(items.length / 6) }, (_, k) => items.slice(k * 6, k * 6 + 6))
      : [items];
    const subrows = chunks.map((ch) => layoutSubrow(ch, spec.targetH, spec.hdrH));
    const rh = 2 * rowPad + subrows.reduce((s, sr) => s + sr.tileH, 0) + subGap * (subrows.length - 1);
    rowLayouts.push({ tier, spec, rh, subrows });
  }

  const H = 2 * pad + rowLayouts.reduce((s, r) => s + r.rh, 0) + rowGap * Math.max(0, rowLayouts.length - 1) + footerH;
  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext("2d");

  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, W, H);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";

  let y = pad;
  for (const row of rowLayouts) {
    const { tier, spec, rh, subrows } = row;
    // Row background
    drawRoundedRectPath(ctx, pad, y, W - 2 * pad, rh, 12);
    ctx.fillStyle = "#f8fafc";
    ctx.fill();
    ctx.lineWidth = 2;
    ctx.strokeStyle = "#e2e8f0";
    ctx.stroke();

    // Left colored tier rail
    ctx.save();
    drawRoundedRectPath(ctx, pad, y, badgeW, rh, 12);
    ctx.fillStyle = spec.color;
    ctx.fill();
    ctx.fillRect(pad + badgeW - 12, y, 12, rh);
    ctx.restore();

    ctx.font = `800 84px "Geist", -apple-system, BlinkMacSystemFont, "Helvetica Neue", sans-serif`;
    ctx.fillStyle = spec.fg;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(tier, pad + badgeW / 2, y + rh / 2 + 2);

    if (!subrows.length) {
      ctx.font = `500 26px "Geist Mono", ui-monospace, SFMono-Regular, Menlo, monospace`;
      ctx.fillStyle = "#64748b";
      ctx.textAlign = "left";
      const sPngEmpty = mineActive
        ? "Open — no layout placed in S tier"
        : (isPkTieringActive()
          ? "Open — #1 needs ≥1700 Elo and a +25 lead over #2"
          : "Open — no layout has earned S tier yet");
      ctx.fillText(sPngEmpty, innerX + 16, y + rh / 2 + 1);
    }

    let sy = y + rowPad;
    const radius = 9;
    for (const sr of subrows) {
      let cx = innerX;
      for (const t of sr.tiles) {
        const cw = t.cw;
        const th = sr.tileH;
        const hdrH = spec.hdrH;

        ctx.save();
        drawRoundedRectPath(ctx, cx, sy, cw, th, radius);
        ctx.fillStyle = t.m.bg || "#0b1220";
        ctx.fill();
        ctx.clip();

        // Tile header bar
        ctx.fillStyle = "#f8fafc";
        ctx.fillRect(cx, sy, cw, hdrH);
        ctx.fillStyle = "#dae0ea";
        ctx.fillRect(cx, sy + hdrH - 1.5, cw, 1.5);

        let fsize = Math.round(hdrH * 0.52);
        ctx.font = `700 ${fsize}px "Geist", -apple-system, BlinkMacSystemFont, "Helvetica Neue", sans-serif`;
        while (ctx.measureText(t.m.name).width > cw - 18 && fsize > 14) {
          fsize -= 1;
          ctx.font = `700 ${fsize}px "Geist", -apple-system, BlinkMacSystemFont, "Helvetica Neue", sans-serif`;
        }
        ctx.fillStyle = "#0f172a";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(t.m.name, cx + cw / 2, sy + hdrH / 2 + 1);

        // Fit SVG crisply inside tile body
        const bx = cx + padIn;
        const by = sy + hdrH + padIn;
        const bw = cw - 2 * padIn;
        const bh = th - hdrH - 2 * padIn;
        const sc = Math.min(bw / t.w, bh / t.h);
        const dw = Math.round(t.w * sc);
        const dh = Math.round(t.h * sc);
        t.img.width = dw;
        t.img.height = dh;
        ctx.drawImage(t.img, bx + Math.round((bw - dw) / 2), by + Math.round((bh - dh) / 2), dw, dh);
        ctx.restore();

        drawRoundedRectPath(ctx, cx, sy, cw, th, radius);
        ctx.lineWidth = 2;
        ctx.strokeStyle = "#dae0ea";
        ctx.stroke();

        cx += cw + gap;
      }
      sy += sr.tileH + subGap;
    }

    y += rh + rowGap;
  }

  // Subtle footer strip
  const fy = H - pad - Math.round(footerH / 2) + 12;
  ctx.font = `500 22px "Geist Mono", ui-monospace, SFMono-Regular, Menlo, monospace`;
  ctx.fillStyle = "#64748b";
  ctx.textBaseline = "middle";
  ctx.textAlign = "left";
  ctx.fillText(`"${PROMPT_TEXT}"`, pad + 4, fy);
  ctx.font = `650 22px "Geist Mono", ui-monospace, SFMono-Regular, Menlo, monospace`;
  ctx.textAlign = "right";
  ctx.fillText(mineActive ? "My Ranking · pelican.tokenzhang.com" : "pelican.tokenzhang.com", W - pad - 4, fy);

  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("Tier list PNG encoding failed"))), "image/png");
  });
}

const tierModal = document.getElementById("tier-modal");
const tierPreviewImg = document.getElementById("tier-preview-img");
const tierLoading = document.getElementById("tier-loading");
const tierModalState = { blob: null, blobUrl: "", seq: 0 };

async function openTierModal() {
  if (!tierModal || !MODELS.length) return;
  const titleEl = document.getElementById("tier-modal-title");
  if (titleEl) titleEl.textContent = isMyRankingActive() ? "My Tier List PNG" : "Tier List PNG";
  tierModal.hidden = false;
  document.body.style.overflow = "hidden";
  const seq = ++tierModalState.seq;
  tierModalState.blob = null;
  tierPreviewImg.classList.add("is-loading");
  tierLoading.hidden = false;
  try {
    const blob = await renderTierListPngBlob();
    if (seq !== tierModalState.seq) return;
    if (tierModalState.blobUrl) URL.revokeObjectURL(tierModalState.blobUrl);
    tierModalState.blob = blob;
    tierModalState.blobUrl = URL.createObjectURL(blob);
    tierPreviewImg.src = tierModalState.blobUrl;
  } catch {
    if (seq === tierModalState.seq) showToast("Failed to render tier list PNG", true);
  } finally {
    if (seq === tierModalState.seq) {
      tierPreviewImg.classList.remove("is-loading");
      tierLoading.hidden = true;
    }
  }
}

function closeTierModal() {
  if (!tierModal) return;
  tierModal.hidden = true;
  document.body.style.overflow = "";
}

async function copyTierListPng() {
  if (!navigator.clipboard || typeof ClipboardItem === "undefined") {
    showToast("Clipboard PNG not supported — try Save PNG", true);
    return false;
  }
  const pngSource = tierModalState.blob ? Promise.resolve(tierModalState.blob) : renderTierListPngBlob();
  try {
    await navigator.clipboard.write([new ClipboardItem({ "image/png": tierModalState.blob || pngSource })]);
    showToast("Copied PNG to clipboard");
    return true;
  } catch {
    try {
      const blob = await pngSource;
      await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
      showToast("Copied PNG to clipboard");
      return true;
    } catch {
      showToast("Could not copy PNG — try Save PNG instead", true);
      return false;
    }
  }
}

async function downloadTierListPng() {
  try {
    const blob = tierModalState.blob || await renderTierListPngBlob();
    const objUrl = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = objUrl;
    a.download = isMyRankingActive() ? "my-chip-pelican-tier-list.png" : "chip-pelican-tier-list.png";
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(objUrl), 5000);
    showToast(`Saved ${a.download}`);
  } catch {
    showToast("Failed to export tier list PNG", true);
  }
}

function setupTierModal() {
  if (!tierModal) return;
  document.getElementById("tier-copy-png").addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    const prev = btn.textContent;
    const ok = await copyTierListPng();
    btn.textContent = ok ? "Copied ✓" : "Copy failed";
    setTimeout(() => { btn.textContent = prev; }, 1400);
  });
  document.getElementById("tier-download-png").addEventListener("click", downloadTierListPng);
  document.getElementById("tier-close").addEventListener("click", closeTierModal);
}

function setupCompareModal() {
  document.querySelectorAll("[data-cmp-count]").forEach((btn) => {
    btn.addEventListener("click", () => setCompareCount(Number(btn.dataset.cmpCount)));
  });
  document.getElementById("cmp-copy-png").addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    const prev = btn.textContent;
    const ok = await copyComparePng();
    btn.textContent = ok ? "Copied ✓" : "Copy failed";
    setTimeout(() => { btn.textContent = prev; }, 1400);
  });
  document.getElementById("cmp-download-png").addEventListener("click", downloadComparePng);
  document.getElementById("cmp-close").addEventListener("click", closeCompare);
}

function openImageCtxMenu(model, x, y, inLightbox) {
  if (!ctxMenu || !model) return;
  const shown = isRevealed(model.id);
  ctxMenu.innerHTML = "";

  const addItem = (label, icon, onClick, primary = false) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.role = "menuitem";
    btn.className = `ctx-item${primary ? " is-primary" : ""}`;
    btn.innerHTML = `${icon}<span>${label}</span>`;
    btn.addEventListener("click", () => {
      closeCtxMenu();
      onClick();
    });
    ctxMenu.appendChild(btn);
  };
  const addSep = () => {
    const hr = document.createElement("div");
    hr.className = "ctx-sep";
    ctxMenu.appendChild(hr);
  };

  addItem("Copy PNG to clipboard", CTX_ICONS.copy, () => copyModelPng(model), true);
  addItem("Save PNG", CTX_ICONS.download, () => downloadModelPng(model));
  addItem("Open PNG in new tab", CTX_ICONS.openTab, () => openModelPngTab(model));

  addSep();
  addItem("Compare with same family…", CTX_ICONS.compare, () => {
    if (inLightbox) closeLightbox();
    openCompareForModel(model.id);
  });
  if (!inLightbox) {
    addItem("Inspect fullscreen", CTX_ICONS.zoom, () => openLightbox(model.id));
  }
  if (shown) {
    addItem("Open raw SVG", CTX_ICONS.code, () => window.open(`/svgs/${model.id}.svg`, "_blank", "noopener"));
    addItem("Download SVG", CTX_ICONS.download, () => {
      const a = document.createElement("a");
      a.href = `/svgs/${model.id}.svg`;
      a.download = `${model.id}.svg`;
      document.body.appendChild(a);
      a.click();
      a.remove();
    });
  }

  const hint = document.createElement("div");
  hint.className = "ctx-hint";
  hint.textContent = "Shift + Right-click for browser menu";
  ctxMenu.appendChild(hint);

  ctxMenu.hidden = false;
  // Clamp menu within viewport
  const mw = ctxMenu.offsetWidth;
  const mh = ctxMenu.offsetHeight;
  const left = Math.min(x, window.innerWidth - mw - 10);
  const top = Math.min(y, window.innerHeight - mh - 10);
  ctxMenu.style.left = `${Math.max(8, left)}px`;
  ctxMenu.style.top = `${Math.max(8, top)}px`;
}

function openCompareCtxMenu(x, y) {
  if (!ctxMenu) return;
  ctxMenu.innerHTML = "";
  const addItem = (label, icon, onClick, primary = false) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.role = "menuitem";
    btn.className = `ctx-item${primary ? " is-primary" : ""}`;
    btn.innerHTML = `${icon}<span>${label}</span>`;
    btn.addEventListener("click", () => {
      closeCtxMenu();
      onClick();
    });
    ctxMenu.appendChild(btn);
  };
  addItem("Copy PNG to clipboard", CTX_ICONS.copy, () => copyComparePng(), true);
  addItem("Save PNG", CTX_ICONS.download, () => downloadComparePng());
  const hint = document.createElement("div");
  hint.className = "ctx-hint";
  hint.textContent = "Shift + Right-click for browser menu";
  ctxMenu.appendChild(hint);

  ctxMenu.hidden = false;
  const mw = ctxMenu.offsetWidth;
  const mh = ctxMenu.offsetHeight;
  ctxMenu.style.left = `${Math.max(8, Math.min(x, window.innerWidth - mw - 10))}px`;
  ctxMenu.style.top = `${Math.max(8, Math.min(y, window.innerHeight - mh - 10))}px`;
}

function setupImageContextMenu() {
  document.addEventListener("contextmenu", (e) => {
    if (e.shiftKey) return; // Allow native browser menu on Shift+Right-click

    if (tierModal && !tierModal.hidden && e.target.closest("#tier-stage")) {
      e.preventDefault();
      ctxMenu.innerHTML = "";
      const addTierItem = (label, icon, onClick, primary = false) => {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.role = "menuitem";
        btn.className = `ctx-item${primary ? " is-primary" : ""}`;
        btn.innerHTML = `${icon}<span>${label}</span>`;
        btn.addEventListener("click", () => { closeCtxMenu(); onClick(); });
        ctxMenu.appendChild(btn);
      };
      addTierItem("Copy PNG to clipboard", CTX_ICONS.copy, () => copyTierListPng(), true);
      addTierItem("Save PNG", CTX_ICONS.download, () => downloadTierListPng());
      const hint = document.createElement("div");
      hint.className = "ctx-hint";
      hint.textContent = "Shift + Right-click for browser menu";
      ctxMenu.appendChild(hint);
      ctxMenu.hidden = false;
      ctxMenu.style.left = `${Math.max(8, Math.min(e.clientX, window.innerWidth - ctxMenu.offsetWidth - 10))}px`;
      ctxMenu.style.top = `${Math.max(8, Math.min(e.clientY, window.innerHeight - ctxMenu.offsetHeight - 10))}px`;
      return;
    }

    if (!cmpModal.hidden && e.target.closest("#cmp-stage")) {
      e.preventDefault();
      openCompareCtxMenu(e.clientX, e.clientY);
      return;
    }

    let model = null;
    let inLightbox = false;
    let isBlindPkImg = false;

    if (!lightbox.hidden && e.target.closest("#lb-viewport")) {
      model = state.visibleList[state.activeIndex] || null;
      inLightbox = true;
      isBlindPkImg = lbForceBlind;
    } else {
      const card = e.target.closest(".card-media") ? e.target.closest(".card") : null;
      const pkCard = e.target.closest(".pk-media") ? e.target.closest(".pk-card") : null;
      const stackCard = e.target.closest(".stack-card");
      const id = card?.dataset.id || pkCard?.dataset.id || stackCard?.dataset.id;
      if (pkCard && !pkState.revealed) isBlindPkImg = true;
      if (id) model = MODELS.find((m) => m.id === id) || null;
    }

    if (!model) {
      closeCtxMenu();
      return;
    }

    e.preventDefault();
    if (isBlindPkImg) {
      ctxMenu.innerHTML = "";
      const addBlindItem = (label, icon, onClick, primary = false) => {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.role = "menuitem";
        btn.className = `ctx-item${primary ? " is-primary" : ""}`;
        btn.innerHTML = `${icon}<span>${label}</span>`;
        btn.addEventListener("click", () => { closeCtxMenu(); onClick(); });
        ctxMenu.appendChild(btn);
      };
      addBlindItem("Copy PNG to clipboard", CTX_ICONS.copy, () => copyModelPng(model), true);
      addBlindItem("Save PNG", CTX_ICONS.download, () => downloadModelPng(model, true));
      if (!inLightbox) addBlindItem("Zoom fullscreen", CTX_ICONS.zoom, () => openLightbox(model.id, false, true));
      const hint = document.createElement("div");
      hint.className = "ctx-hint";
      hint.textContent = "Shift + Right-click for browser menu";
      ctxMenu.appendChild(hint);
      ctxMenu.hidden = false;
      ctxMenu.style.left = `${Math.max(8, Math.min(e.clientX, window.innerWidth - ctxMenu.offsetWidth - 10))}px`;
      ctxMenu.style.top = `${Math.max(8, Math.min(e.clientY, window.innerHeight - ctxMenu.offsetHeight - 10))}px`;
      return;
    }
    openImageCtxMenu(model, e.clientX, e.clientY, inLightbox);
  });

  document.addEventListener("pointerdown", (e) => {
    if (!ctxMenu.hidden && !ctxMenu.contains(e.target)) closeCtxMenu();
  });
  window.addEventListener("scroll", closeCtxMenu, { passive: true });
  window.addEventListener("resize", closeCtxMenu);
}

init();
