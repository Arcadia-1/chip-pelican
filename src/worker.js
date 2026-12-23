const VALID_MODELS = new Set([
  "gpt-6-3-astra",
  "gemini-4-carbon",
  "claude-opus-5-6",
  "claude-opus-5-6-virtuoso",
  "claude-sonnet-5-6",
  "gemini-4-neon-extra",
  "gemini-4-hydrogen-extra",
  "gpt-6-2-astra",
  "minimax-m4",
  "qwen-4-max",
  "deepseek-v41f-1214",
  "claude-fable-5-2",
  "claude-fable-5-1",
  "gpt-6-2-sol",
  "gpt-6-1-terra",
  "claude-opus-5-5",
  "claude-opus-4-7",
  "claude-sonnet-5-5",
  "claude-fable-5",
  "doubao-2-2-turbo",
  "glm-5-4",
  "kimi-k31-pro",
  "kimi-k32-flash",
  "claude-opus-4-8",
  "claude-opus-4-5",
  "claude-haiku-5-5",
  "gemini-3.5-flash-lite",
]);

const VALID_MODELS_LIST = [...VALID_MODELS];
const PK_PROVISIONAL_BELOW = 12;
const PK_PRIOR_W = 2.0; // Symmetric virtual-draw prior vs 1500-Elo anchor (smooth cold start, strictly concave BT MLE)

function pkPairKey(a, b) {
  return a < b ? `${a}|${b}` : `${b}|${a}`;
}

function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx > 0) {
      out[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
    }
  }
  return out;
}

function jsonResponse(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...extraHeaders,
    },
  });
}

function isLikelyBot(ua) {
  if (!ua) return false;
  return /bot|crawler|spider|slurp|curl|wget|python-requests/i.test(ua);
}

function utcDay(ts = Date.now()) {
  return new Date(ts).toISOString().slice(0, 10);
}

function normalizePath(raw) {
  if (!raw || typeof raw !== "string") return "/";
  let p = raw.split("?")[0].split("#")[0].trim();
  if (!p.startsWith("/")) p = "/";
  if (p.length > 1 && p.endsWith("/")) p = p.slice(0, -1);
  if (p.length > 80) p = p.slice(0, 80);
  return p || "/";
}

function normalizeSource(referrer, utmSource, selfHost) {
  const u = String(utmSource || "").trim().toLowerCase();
  if (u) {
    if (u.includes("wechat") || u === "wx") return "social:wechat";
    if (u.includes("xhs") || u.includes("xiaohongshu") || u.includes("rednote")) return "social:xiaohongshu";
    if (u === "x" || u.includes("twitter")) return "social:x";
    if (u.includes("linkedin")) return "social:linkedin";
    if (u.includes("github")) return "social:github";
    if (u.includes("zhihu")) return "social:zhihu";
    if (u.includes("bilibili")) return "social:bilibili";
    if (u.includes("reddit")) return "social:reddit";
    if (u.includes("email") || u.includes("newsletter")) return "campaign:email";
    if (u.includes("qr")) return "campaign:qr";
    if (u.includes("rss")) return "campaign:rss";
    return "campaign:other";
  }

  if (!referrer || typeof referrer !== "string") return "direct-or-unknown";
  let host = "";
  try {
    host = new URL(referrer).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return "direct-or-unknown";
  }
  if (!host || host === selfHost || host === "pelican.tokenzhang.com") return "direct-or-unknown";

  if (host === "google.com" || host.startsWith("google.") || host.endsWith(".google.com")) return "search:google";
  if (host === "bing.com" || host.endsWith(".bing.com")) return "search:bing";
  if (host === "baidu.com" || host.endsWith(".baidu.com")) return "search:baidu";
  if (host === "duckduckgo.com") return "search:duckduckgo";
  if (host.includes("yahoo.")) return "search:yahoo";
  if (host.includes("yandex.")) return "search:yandex";
  if (host === "ecosia.org") return "search:ecosia";
  if (host.includes("naver.com")) return "search:naver";
  if (host.includes("sogou.com")) return "search:sogou";
  if (host === "so.com") return "search:360";

  if (host === "t.co" || host === "x.com" || host === "twitter.com" || host.endsWith(".twitter.com")) return "social:x";
  if (host === "lnkd.in" || host === "linkedin.com" || host.endsWith(".linkedin.com")) return "social:linkedin";
  if (host.includes("weixin.qq.com") || host.includes("wechat.com")) return "social:wechat";
  if (host.includes("xiaohongshu.com") || host.includes("xhslink.com")) return "social:xiaohongshu";
  if (host === "github.com" || host.endsWith(".github.com")) return "social:github";
  if (host === "reddit.com" || host.endsWith(".reddit.com")) return "social:reddit";
  if (host === "zhihu.com" || host.endsWith(".zhihu.com")) return "social:zhihu";
  if (host === "bilibili.com" || host.endsWith(".bilibili.com")) return "social:bilibili";
  if (host === "facebook.com" || host.endsWith(".facebook.com") || host === "fb.me") return "social:facebook";
  if (host === "instagram.com" || host.endsWith(".instagram.com")) return "social:instagram";

  return `ref:${host.slice(0, 64)}`;
}

export class VotesDO {
  constructor(state) {
    this.sql = state.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS model_counts (
        model_id TEXT PRIMARY KEY,
        up_count INTEGER NOT NULL DEFAULT 0,
        down_count INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS visitor_votes (
        visitor_id TEXT NOT NULL,
        model_id TEXT NOT NULL,
        vote INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (visitor_id, model_id)
      );
      CREATE TABLE IF NOT EXISTS site_stats (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        pv INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS site_visitors (
        visitor_id TEXT PRIMARY KEY,
        first_seen INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS daily_stats (
        day TEXT PRIMARY KEY,
        pv INTEGER NOT NULL DEFAULT 0,
        uv INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS daily_visitors (
        day TEXT NOT NULL,
        visitor_id TEXT NOT NULL,
        PRIMARY KEY (day, visitor_id)
      );
      CREATE TABLE IF NOT EXISTS geo_points (
        lat INTEGER NOT NULL,
        lng INTEGER NOT NULL,
        count INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (lat, lng)
      );
      CREATE TABLE IF NOT EXISTS country_stats (
        code TEXT PRIMARY KEY,
        pv INTEGER NOT NULL DEFAULT 0,
        uv INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS source_stats (
        source TEXT PRIMARY KEY,
        pv INTEGER NOT NULL DEFAULT 0,
        uv INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS path_stats (
        path TEXT PRIMARY KEY,
        pv INTEGER NOT NULL DEFAULT 0,
        uv INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS pk_votes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        visitor_id TEXT NOT NULL,
        left_id TEXT NOT NULL,
        right_id TEXT NOT NULL,
        pair_key TEXT NOT NULL,
        choice TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        UNIQUE(visitor_id, pair_key)
      );
      CREATE INDEX IF NOT EXISTS idx_pk_votes_pair ON pk_votes(pair_key);
      CREATE INDEX IF NOT EXISTS idx_pk_votes_visitor ON pk_votes(visitor_id);
      INSERT OR IGNORE INTO site_stats (id, pv) VALUES (1, 0);
    `);
  }

  computePkAggregate() {
    if (this._pkAggCache) return this._pkAggCache;
    const models = VALID_MODELS_LIST;
    const k = models.length;
    const idx = new Map(models.map((id, i) => [id, i]));
    const W = Array.from({ length: k }, () => new Float64Array(k));
    const N = Array.from({ length: k }, () => new Float64Array(k));
    const wins = new Int32Array(k);
    const losses = new Int32Array(k);
    const ties = new Int32Array(k);
    const matches = new Int32Array(k);
    const pairCounts = new Map();

    const rows = this.sql
      .exec("SELECT left_id, right_id, pair_key, choice FROM pk_votes")
      .toArray();

    let totalPkVotes = 0;
    for (const r of rows) {
      const i = idx.get(r.left_id);
      const j = idx.get(r.right_id);
      if (i === undefined || j === undefined || i === j) continue;
      totalPkVotes += 1;
      pairCounts.set(r.pair_key, (pairCounts.get(r.pair_key) || 0) + 1);
      N[i][j] += 1;
      N[j][i] += 1;
      matches[i] += 1;
      matches[j] += 1;
      if (r.choice === "left") {
        W[i][j] += 1;
        wins[i] += 1;
        losses[j] += 1;
      } else if (r.choice === "right") {
        W[j][i] += 1;
        wins[j] += 1;
        losses[i] += 1;
      } else {
        W[i][j] += 0.5;
        W[j][i] += 0.5;
        ties[i] += 1;
        ties[j] += 1;
      }
    }

    // Regularized Bradley-Terry MM solver (Hunter 2004) anchored at Elo 1500
    const p = new Float64Array(k).fill(1);
    if (totalPkVotes > 0) {
      const nextP = new Float64Array(k);
      for (let iter = 0; iter < 80; iter++) {
        let maxDiff = 0;
        for (let i = 0; i < k; i++) {
          let num = PK_PRIOR_W;
          let den = (2 * PK_PRIOR_W) / (p[i] + 1);
          const wi = W[i];
          const ni = N[i];
          for (let j = 0; j < k; j++) {
            if (i === j || ni[j] === 0) continue;
            num += wi[j];
            den += ni[j] / (p[i] + p[j]);
          }
          const val = num / den;
          const diff = Math.abs(Math.log(val) - Math.log(p[i]));
          if (diff > maxDiff) maxDiff = diff;
          nextP[i] = val;
        }
        p.set(nextP);
        if (maxDiff < 1e-8) break;
      }
    }

    const scale = 400 / Math.LN10;
    const ratings = {};
    for (let i = 0; i < k; i++) {
      const id = models[i];
      ratings[id] = {
        elo: Math.round(1500 + scale * Math.log(p[i])),
        wins: wins[i],
        losses: losses[i],
        ties: ties[i],
        matches: matches[i],
        provisional: matches[i] < PK_PROVISIONAL_BELOW,
      };
    }

    this._pkAggCache = { totalPkVotes, ratings, pairCounts };
    return this._pkAggCache;
  }

  computePkState(visitorId = "") {
    const agg = this.computePkAggregate();
    let myPkCount = 0;
    const seenPairs = new Set();
    if (visitorId) {
      const mrows = this.sql
        .exec("SELECT pair_key FROM pk_votes WHERE visitor_id = ?", visitorId)
        .toArray();
      myPkCount = mrows.length;
      for (const r of mrows) seenPairs.add(r.pair_key);
    }

    return {
      totalPkVotes: agg.totalPkVotes,
      myPkCount,
      ratings: agg.ratings,
      pairCounts: agg.pairCounts,
      seenPairs,
    };
  }

  pickNextPkPair(visitorId, skipPairKey = "") {
    const pk = this.computePkState(visitorId);
    const models = VALID_MODELS_LIST;
    const unseen = [];
    for (let i = 0; i < models.length; i++) {
      for (let j = i + 1; j < models.length; j++) {
        const a = models[i];
        const b = models[j];
        const key = pkPairKey(a, b);
        if (!pk.seenPairs.has(key)) {
          unseen.push([a, b, key]);
        }
      }
    }

    if (unseen.length === 0) {
      return {
        exhausted: true,
        remaining: 0,
        totalPkVotes: pk.totalPkVotes,
        myPkCount: pk.myPkCount,
        ratings: pk.ratings,
      };
    }

    // Avoid immediately re-serving a pair the visitor just clicked Skip on (if alternatives exist)
    let pool = unseen.length > 1 && skipPairKey
      ? unseen.filter(([, , key]) => key !== skipPairKey)
      : unseen;
    if (!pool.length) pool = unseen;

    const matchCount = (id) => pk.ratings[id]?.matches || 0;
    const eloOf = (id) => pk.ratings[id]?.elo || 1500;
    const pairCount = (key) => pk.pairCounts.get(key) || 0;

    // Identify provisional / least-compared models (fast-tracks newly added models like Opus 5.6!)
    const minMatches = Math.min(...models.map(matchCount));
    const isUrgent = (id) => matchCount(id) <= Math.min(PK_PROVISIONAL_BELOW - 1, minMatches + 1);
    const urgentPairs = pool.filter(([a, b]) => isUrgent(a) || isUrgent(b));

    let candidates = pool;
    let reason = "least-compared";
    const swissReady = pk.totalPkVotes >= 15 && minMatches >= 2;

    // Once every model has >=2 battles, run Swiss close-Elo clashes 60% of the time so
    // undefeated / top-tier models immediately face EACH OTHER instead of farming weak models!
    if (swissReady && Math.random() < 0.6) {
      const close = pool.filter(([a, b]) => Math.abs(eloOf(a) - eloOf(b)) <= 140);
      if (close.length >= 4) {
        // Favor high-Elo top-half clashes half the time to sharpen S/A boundaries quickly
        const topClose = close.filter(([a, b]) => Math.min(eloOf(a), eloOf(b)) >= 1520);
        candidates = (topClose.length >= 2 && Math.random() < 0.55) ? topClose : close;
        reason = "swiss-elo";
      }
    } else if (urgentPairs.length > 0) {
      // Fast-track the absolute least-compared models, preferring informative nearby-Elo opponents
      const closeUrgent = pk.totalPkVotes >= 15
        ? urgentPairs.filter(([a, b]) => Math.abs(eloOf(a) - eloOf(b)) <= 220)
        : [];
      candidates = closeUrgent.length >= 3 ? closeUrgent : urgentPairs;
      reason = "provisional";
    }

    const fewest = Math.min(...candidates.map(([, , key]) => pairCount(key)));
    const least = candidates.filter(([, , key]) => pairCount(key) === fewest);
    const chosen = least[Math.floor(Math.random() * least.length)];
    const [first, second] = chosen;
    const flip = Math.random() < 0.5;

    return {
      exhausted: false,
      leftId: flip ? first : second,
      rightId: flip ? second : first,
      reason,
      remaining: unseen.length,
      totalPkVotes: pk.totalPkVotes,
      myPkCount: pk.myPkCount,
      ratings: pk.ratings,
    };
  }

  getSiteStats() {
    const pvRow = this.sql.exec("SELECT pv FROM site_stats WHERE id = 1").toArray()[0];
    const uvRow = this.sql.exec("SELECT COUNT(*) AS uv FROM site_visitors").toArray()[0];
    return {
      pv: pvRow ? Number(pvRow.pv) : 0,
      uv: uvRow ? Number(uvRow.uv) : 0,
    };
  }

  buildAnalyticsSummary() {
    const totals = this.getSiteStats();
    const todayIso = utcDay();

    const dayRows = this.sql
      .exec("SELECT day, pv, uv FROM daily_stats ORDER BY day ASC LIMIT 400")
      .toArray();
    const days = [];
    if (dayRows.length > 0) {
      const map = new Map(dayRows.map((r) => [r.day, { pv: Number(r.pv) || 0, uv: Number(r.uv) || 0 }]));
      const startIso = dayRows[0].day;
      const endIso = dayRows[dayRows.length - 1].day > todayIso ? dayRows[dayRows.length - 1].day : todayIso;
      let cur = new Date(startIso + "T00:00:00.000Z");
      const end = new Date(endIso + "T00:00:00.000Z");
      let guard = 0;
      while (cur <= end && guard < 400) {
        const d = cur.toISOString().slice(0, 10);
        const rec = map.get(d) || { pv: 0, uv: 0 };
        days.push({ date: d, pv: rec.pv, uv: rec.uv });
        cur.setUTCDate(cur.getUTCDate() + 1);
        guard++;
      }
    } else {
      days.push({ date: todayIso, pv: totals.pv, uv: totals.uv });
    }

    const todayRec = days.find((d) => d.date === todayIso) || { pv: 0, uv: 0 };

    const points = this.sql
      .exec("SELECT lat, lng, count FROM geo_points ORDER BY count DESC LIMIT 2000")
      .toArray()
      .map((r) => ({ lat: Number(r.lat), lng: Number(r.lng), count: Number(r.count) || 0 }));

    const countries = this.sql
      .exec("SELECT code, pv, uv FROM country_stats ORDER BY uv DESC, pv DESC LIMIT 200")
      .toArray()
      .map((r) => ({ code: r.code, pv: Number(r.pv) || 0, uv: Number(r.uv) || 0 }));

    const sources = this.sql
      .exec("SELECT source, pv, uv FROM source_stats ORDER BY uv DESC, pv DESC LIMIT 100")
      .toArray()
      .map((r) => ({ source: r.source, pv: Number(r.pv) || 0, uv: Number(r.uv) || 0 }));

    const paths = this.sql
      .exec("SELECT path, pv, uv FROM path_stats ORDER BY uv DESC, pv DESC LIMIT 100")
      .toArray()
      .map((r) => ({ path: r.path, pv: Number(r.pv) || 0, uv: Number(r.uv) || 0 }));

    const sumMetrics = (arr) =>
      arr.reduce((acc, r) => ({ pv: acc.pv + r.pv, uv: acc.uv + r.uv }), { pv: 0, uv: 0 });

    return {
      generatedAt: new Date().toISOString(),
      totals,
      today: { pv: todayRec.pv, uv: todayRec.uv },
      days,
      points,
      countries,
      sources,
      paths,
      breakdownTotals: {
        countries: sumMetrics(countries),
        sources: sumMetrics(sources),
        pages: sumMetrics(paths),
        paths: sumMetrics(paths),
      },
    };
  }

  async fetch(request) {
    const url = new URL(request.url);
    const visitorId = request.headers.get("x-visitor-id") || "";

    if (request.method === "GET" && url.pathname === "/stats") {
      return jsonResponse(this.getSiteStats());
    }

    if (request.method === "GET" && url.pathname === "/analytics") {
      return jsonResponse(this.buildAnalyticsSummary());
    }

    if (request.method === "POST" && url.pathname === "/hit") {
      const ua = request.headers.get("user-agent") || "";
      if (!isLikelyBot(ua)) {
        let payload = {};
        try {
          const text = await request.text();
          if (text) payload = JSON.parse(text);
        } catch {}

        const now = Date.now();
        const day = utcDay(now);
        const path = normalizePath(payload.path || "/");
        const country = (request.headers.get("x-cf-country") || "XX").slice(0, 8);
        const source = request.headers.get("x-visit-source") || "direct-or-unknown";
        const latRaw = request.headers.get("x-cf-lat");
        const lngRaw = request.headers.get("x-cf-lng");

        // Total PV + global UV check
        this.sql.exec("UPDATE site_stats SET pv = pv + 1 WHERE id = 1");
        let isNewGlobal = false;
        if (visitorId) {
          const exists = this.sql
            .exec("SELECT 1 FROM site_visitors WHERE visitor_id = ?", visitorId)
            .toArray().length > 0;
          if (!exists) {
            isNewGlobal = true;
            this.sql.exec(
              "INSERT INTO site_visitors (visitor_id, first_seen) VALUES (?, ?)",
              visitorId,
              now
            );
          }
        }

        // Daily PV + daily UV
        let isNewDaily = false;
        if (visitorId) {
          const seenToday = this.sql
            .exec("SELECT 1 FROM daily_visitors WHERE day = ? AND visitor_id = ?", day, visitorId)
            .toArray().length > 0;
          if (!seenToday) {
            isNewDaily = true;
            this.sql.exec(
              "INSERT INTO daily_visitors (day, visitor_id) VALUES (?, ?)",
              day,
              visitorId
            );
          }
        }
        this.sql.exec(
          "INSERT INTO daily_stats (day, pv, uv) VALUES (?, 1, ?) ON CONFLICT(day) DO UPDATE SET pv = pv + 1, uv = uv + ?",
          day,
          isNewDaily ? 1 : 0,
          isNewDaily ? 1 : 0
        );

        // 1-degree geo heatmap bucket
        if (latRaw !== null && lngRaw !== null && latRaw !== "" && lngRaw !== "") {
          const lat = Math.round(Number(latRaw));
          const lng = Math.round(Number(lngRaw));
          if (Number.isFinite(lat) && Number.isFinite(lng) && lat >= -58 && lat <= 84 && lng >= -180 && lng <= 180) {
            this.sql.exec(
              "INSERT INTO geo_points (lat, lng, count) VALUES (?, ?, 1) ON CONFLICT(lat, lng) DO UPDATE SET count = count + 1",
              lat,
              lng
            );
          }
        }

        // Additive breakdown tables (UV attributed once to visitor's first observed entry)
        const uvInc = isNewGlobal ? 1 : 0;
        this.sql.exec(
          "INSERT INTO country_stats (code, pv, uv) VALUES (?, 1, ?) ON CONFLICT(code) DO UPDATE SET pv = pv + 1, uv = uv + ?",
          country,
          uvInc,
          uvInc
        );
        this.sql.exec(
          "INSERT INTO source_stats (source, pv, uv) VALUES (?, 1, ?) ON CONFLICT(source) DO UPDATE SET pv = pv + 1, uv = uv + ?",
          source,
          uvInc,
          uvInc
        );
        this.sql.exec(
          "INSERT INTO path_stats (path, pv, uv) VALUES (?, 1, ?) ON CONFLICT(path) DO UPDATE SET pv = pv + 1, uv = uv + ?",
          path,
          uvInc,
          uvInc
        );
      }
      return jsonResponse(this.getSiteStats());
    }

    if (request.method === "GET" && url.pathname === "/votes") {
      const votes = {};
      for (const id of VALID_MODELS) {
        votes[id] = { up: 0, down: 0, score: 0 };
      }
      const rows = this.sql.exec("SELECT model_id, up_count, down_count FROM model_counts").toArray();
      for (const r of rows) {
        if (votes[r.model_id]) {
          const up = Number(r.up_count) || 0;
          const down = Number(r.down_count) || 0;
          votes[r.model_id] = { up, down, score: up - down };
        }
      }

      const mine = {};
      if (visitorId) {
        const mrows = this.sql.exec(
          "SELECT model_id, vote FROM visitor_votes WHERE visitor_id = ?",
          visitorId
        ).toArray();
        for (const r of mrows) {
          mine[r.model_id] = Number(r.vote) || 0;
        }
      }
      const pk = this.computePkState(visitorId);
      return jsonResponse({
        votes,
        mine,
        pk: {
          totalPkVotes: pk.totalPkVotes,
          myPkCount: pk.myPkCount,
          ratings: pk.ratings,
        },
      });
    }

    if (request.method === "GET" && url.pathname === "/pk/next") {
      const skip = url.searchParams.get("skip") || "";
      return jsonResponse(this.pickNextPkPair(visitorId, skip));
    }

    if (request.method === "POST" && url.pathname === "/pk/vote") {
      if (!visitorId) return jsonResponse({ error: "Missing visitor id" }, 400);
      let body;
      try {
        body = await request.json();
      } catch {
        return jsonResponse({ error: "Invalid JSON" }, 400);
      }

      const leftId = String(body?.leftId || "");
      const rightId = String(body?.rightId || "");
      const choice = String(body?.choice || "");
      if (
        !VALID_MODELS.has(leftId) ||
        !VALID_MODELS.has(rightId) ||
        leftId === rightId ||
        !["left", "right", "tie"].includes(choice)
      ) {
        return jsonResponse({ error: "Invalid PK vote payload" }, 400);
      }

      const key = pkPairKey(leftId, rightId);
      const existing = this.sql
        .exec("SELECT id FROM pk_votes WHERE visitor_id = ? AND pair_key = ?", visitorId, key)
        .toArray();
      let recorded = false;
      if (existing.length === 0) {
        this.sql.exec(
          "INSERT INTO pk_votes (visitor_id, left_id, right_id, pair_key, choice, created_at) VALUES (?, ?, ?, ?, ?, ?)",
          visitorId,
          leftId,
          rightId,
          key,
          choice,
          Date.now()
        );
        recorded = true;
        this._pkAggCache = null; // Invalidate RAM cache only when a new PK vote is stored
      }

      const pk = this.computePkState(visitorId);
      return jsonResponse({
        ok: true,
        recorded,
        leftId,
        rightId,
        choice,
        totalPkVotes: pk.totalPkVotes,
        myPkCount: pk.myPkCount,
        ratings: pk.ratings,
      });
    }

    if (request.method === "POST" && url.pathname === "/vote") {
      if (!visitorId) return jsonResponse({ error: "Missing visitor id" }, 400);
      let body;
      try {
        body = await request.json();
      } catch {
        return jsonResponse({ error: "Invalid JSON" }, 400);
      }

      const modelId = String(body?.modelId || "");
      const desired = Number(body?.vote);
      if (!VALID_MODELS.has(modelId) || ![1, -1, 0].includes(desired)) {
        return jsonResponse({ error: "Invalid vote payload" }, 400);
      }

      const prevRow = this.sql.exec(
        "SELECT vote FROM visitor_votes WHERE visitor_id = ? AND model_id = ?",
        visitorId,
        modelId
      ).toArray()[0];
      const prev = prevRow ? Number(prevRow.vote) : 0;

      const next = desired === prev ? 0 : desired;
      let dUp = 0;
      let dDown = 0;
      if (prev === 1) dUp -= 1;
      if (prev === -1) dDown -= 1;
      if (next === 1) dUp += 1;
      if (next === -1) dDown += 1;

      if (next === 0) {
        this.sql.exec(
          "DELETE FROM visitor_votes WHERE visitor_id = ? AND model_id = ?",
          visitorId,
          modelId
        );
      } else {
        this.sql.exec(
          "INSERT INTO visitor_votes (visitor_id, model_id, vote, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(visitor_id, model_id) DO UPDATE SET vote = excluded.vote, updated_at = excluded.updated_at",
          visitorId,
          modelId,
          next,
          Date.now()
        );
      }

      this.sql.exec(
        "INSERT INTO model_counts (model_id, up_count, down_count) VALUES (?, MAX(0, ?), MAX(0, ?)) ON CONFLICT(model_id) DO UPDATE SET up_count = MAX(0, up_count + ?), down_count = MAX(0, down_count + ?)",
        modelId,
        dUp,
        dDown,
        dUp,
        dDown
      );

      const cur = this.sql.exec(
        "SELECT up_count, down_count FROM model_counts WHERE model_id = ?",
        modelId
      ).toArray()[0];
      const up = cur ? Number(cur.up_count) : 0;
      const down = cur ? Number(cur.down_count) : 0;

      return jsonResponse({
        modelId,
        up,
        down,
        score: up - down,
        myVote: next,
      });
    }

    return jsonResponse({ error: "Not found" }, 404);
  }
}

const API_PATHS = new Set(["/api/votes", "/api/vote", "/api/pk/next", "/api/pk/vote", "/api/hit", "/api/stats", "/api/analytics"]);

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // Serve /analytics and /analytics/ cleanly from /analytics.html
    if (url.pathname === "/analytics" || url.pathname === "/analytics/") {
      const target = new URL("/analytics.html", url);
      return env.ASSETS.fetch(new Request(target.toString(), { method: request.method, headers: request.headers }));
    }

    if (API_PATHS.has(url.pathname)) {
      const cookies = parseCookies(request.headers.get("cookie"));
      let vid = cookies["pelican_vid"];
      let setCookie = null;
      if (!vid || !/^[a-zA-Z0-9_-]{12,64}$/.test(vid)) {
        vid = crypto.randomUUID().replace(/-/g, "");
        const secure = url.protocol === "https:" ? "; Secure" : "";
        setCookie = `pelican_vid=${vid}; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax${secure}`;
      }

      const id = env.VOTES.idFromName("global-v1");
      const stub = env.VOTES.get(id);
      const internalPath = url.pathname.replace(/^\/api/, "");
      const headers = new Headers(request.headers);
      headers.set("x-visitor-id", vid);

      let bodyText;
      if (request.method === "POST") {
        bodyText = await request.text();
      }

      if (url.pathname === "/api/hit") {
        const cf = request.cf || {};
        headers.set("x-cf-country", cf.country || "XX");
        if (cf.latitude != null && cf.longitude != null) {
          headers.set("x-cf-lat", String(cf.latitude));
          headers.set("x-cf-lng", String(cf.longitude));
        }
        let parsed = {};
        try {
          if (bodyText) parsed = JSON.parse(bodyText);
        } catch {}
        const src = normalizeSource(
          parsed.referrer || request.headers.get("referer") || "",
          parsed.utmSource || "",
          url.hostname.toLowerCase()
        );
        headers.set("x-visit-source", src);
      }

      const doResp = await stub.fetch(
        new Request(`https://votes.internal${internalPath}`, {
          method: request.method,
          headers,
          body: bodyText,
        })
      );

      const respHeaders = new Headers(doResp.headers);
      if (setCookie) respHeaders.append("Set-Cookie", setCookie);
      return new Response(doResp.body, {
        status: doResp.status,
        headers: respHeaders,
      });
    }

    return env.ASSETS.fetch(request);
  },
};
