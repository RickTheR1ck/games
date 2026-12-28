// /api/rank/...  … ゲームのランキング（ずっと残る形。ゲームごとに period:'daily' にすると毎日リセットにもできる）
//
//   POST /api/rank/start   {game}                                   → {sid}       1プレイの始まりに呼ぶ（使い捨ての番号を発行）
//   POST /api/rank/submit  {game, sid, pid, name, score, run}       → {ok, rank, top, day}  結果を送る
//   GET  /api/rank/board?game=xxx                                   → {day, top}  TOP100（60秒キャッシュ）
//
// 料金を守るための作り
//   ・見るだけの人はD1を読まない：TOP100の結果をCloudflareのキャッシュに60秒置いて使い回す
//   ・1人1行（自己ベストだけ上書き）なので、行がどんどん増えない
//   ・スコアの列にインデックスがあるので、TOP100を取るのに約100行しか読まない
//   ・TOP100の外の人には「上位〇%」を出す。全員を数えずに済むよう、タイムを0.5秒ごとの箱に分けた
//     人数表（rank_hist、1ゲーム最大300行ほど）だけを読んで計算する（1回の送信で読むのは約300行）
//
// ズル対策（最低限）
//   ・スタート時にサーバーが使い捨ての番号(sid)を発行し、1回の送信にだけ使える
//   ・サーバーが測った「スタートから送信までの時間」より速いタイムは受け付けない
//   ・ありえないタイム・ありえない連打回数は受け付けない
//   ・プレイヤーIDそのものは表に出さず、ハッシュの頭8文字だけを返す

const GAMES = {
  // order: 'asc' は小さいほど上位（タイム）、'desc' は大きいほど上位（点数・距離）
  // period: 'all' はずっと残るランキング、'daily' は日本時間0時に毎日リセット
  'ichirinsha-touge': { order: 'asc', min: 10, max: 150, maxTapsPerSec: 30, period: 'all', bucket: 0.5 },
  'ichirinsha-touge-1': { order: 'asc', min: 5, max: 60, maxTapsPerSec: 30, period: 'all', bucket: 0.5 },
  'ichirinsha-touge-2': { order: 'asc', min: 8, max: 100, maxTapsPerSec: 30, period: 'all', bucket: 0.5 },
  // こんにゃく：登った高さ(m・画面に出る数字)。大きいほど上位・毎日リセット。プレイ全体の平均で「1秒に登れる高さ」の上限を見る（トランポリンで一気に登っても引っかからない）
  'konnyaku-gake': { order: 'desc', min: 10, max: 30000, maxPerSec: 150, slack: 100, period: 'daily', bucket: 50, anon: '名無しのこんにゃく', also: ['konnyaku-gake-all'] },
  // こんにゃくの歴代ランキング：自分では受け付けず、'konnyaku-gake' に送られた記録を同時に書く（見るのは board?game=konnyaku-gake-all）
  'konnyaku-gake-all': { order: 'desc', min: 10, max: 30000, period: 'all', bucket: 50, anon: '名無しのこんにゃく', secondary: true },
  // タイヤ：ぴったり度(%・小数第2位まで)。コースごとに「今日」と「歴代」。100%を出すには最短でも約4秒かかるので、それより速い記録は受け付けない
  'tire-drift-1': { order: 'desc', min: 1, max: 100, maxPerSec: 25, period: 'daily', bucket: 1, anon: '名無しのタイヤ', also: ['tire-drift-1-all'] },
  'tire-drift-1-all': { order: 'desc', min: 1, max: 100, period: 'all', bucket: 1, anon: '名無しのタイヤ', secondary: true },
  'tire-drift-2': { order: 'desc', min: 1, max: 100, maxPerSec: 25, period: 'daily', bucket: 1, anon: '名無しのタイヤ', also: ['tire-drift-2-all'] },
  'tire-drift-2-all': { order: 'desc', min: 1, max: 100, period: 'all', bucket: 1, anon: '名無しのタイヤ', secondary: true },
  'tire-drift-3': { order: 'desc', min: 1, max: 100, maxPerSec: 25, period: 'daily', bucket: 1, anon: '名無しのタイヤ', also: ['tire-drift-3-all'] },
  'tire-drift-3-all': { order: 'desc', min: 1, max: 100, period: 'all', bucket: 1, anon: '名無しのタイヤ', secondary: true },
};
const TOP_N = 100;
const CACHE_SECONDS = 60;
const SESSION_MAX_AGE = 30 * 60;  // 秒：スタートから30分以上たった番号は使えない
const PRUNE_RATE = 0.02;          // 古い番号を消す確率（50回に1回）
const NAME_MAX = 12;

export async function onRequest(ctx) {
  const { request, env, params } = ctx;
  if (!env.DB) return json({ ok: false, error: 'no-db' }, 503);
  const p = Array.isArray(params.path) ? params.path.join('/') : (params.path || '');
  try {
    if (p === 'start' && request.method === 'POST') return await start(ctx);
    if (p === 'submit' && request.method === 'POST') return await submit(ctx);
    if (p === 'board' && request.method === 'GET') return await board(ctx);
  } catch (e) {
    return json({ ok: false, error: 'server' }, 500);
  }
  return json({ ok: false, error: 'not-found' }, 404);
}

async function start({ request, env }) {
  const body = await readJson(request);
  const game = String(body?.game || '');
  if (!GAMES[game] || GAMES[game].secondary) return json({ ok: false, error: 'bad-game' }, 400);
  const sid = randomId();
  const now = nowSec();
  await env.DB.prepare('INSERT INTO rank_sessions (sid, game, t) VALUES (?, ?, ?)').bind(sid, game, now).run();
  if (Math.random() < PRUNE_RATE) {
    await env.DB.prepare('DELETE FROM rank_sessions WHERE t < ?').bind(now - SESSION_MAX_AGE).run();
  }
  return json({ ok: true, sid });
}

async function submit({ request, env, waitUntil }) {
  const body = await readJson(request);
  const game = String(body?.game || '');
  const cfg = GAMES[game];
  if (!cfg || cfg.secondary) return json({ ok: false, error: 'bad-game' }, 400);

  const sid = String(body.sid || '');
  const pid = String(body.pid || '');
  const score = Number(body.score);
  const run = body.run || {};
  if (!/^[a-f0-9]{32}$/.test(sid)) return json({ ok: false, error: 'bad-sid' }, 400);
  if (!/^[A-Za-z0-9-]{8,64}$/.test(pid)) return json({ ok: false, error: 'bad-pid' }, 400);
  if (!Number.isFinite(score) || score < cfg.min || score > cfg.max) return json({ ok: false, error: 'bad-score' }, 422);

  // 使い捨ての番号を確認して、その場で使用済みにする（同じ番号では2回送れない）
  const now = nowSec();
  const ses = await env.DB.prepare('DELETE FROM rank_sessions WHERE sid = ? AND game = ? RETURNING t').bind(sid, game).first();
  if (!ses) return json({ ok: false, error: 'used-or-unknown' }, 422);
  const elapsed = now - ses.t;
  if (elapsed > SESSION_MAX_AGE) return json({ ok: false, error: 'expired' }, 422);
  // ゲーム内では「せーの！」の前の待ち時間もあるので、サーバーの時計の方が必ず長くなる（1秒だけ誤差を許す）
  if (cfg.order === 'asc' && elapsed + 1 < score) return json({ ok: false, error: 'too-fast' }, 422);
  // 高さ・点数のゲーム：サーバーが測った時間で、ありえない速さで登った記録は受け付けない（slack の分だけ誤差を許す）
  if (cfg.maxPerSec && score > elapsed * cfg.maxPerSec + (cfg.slack || 10)) return json({ ok: false, error: 'too-fast' }, 422);

  // 連打回数のつじつま（両手でめちゃくちゃに連打する人もいるので、1秒に30回までは許す）
  const taps = Number(run.taps);
  if (Number.isFinite(taps) && cfg.order === 'asc' && taps > score * cfg.maxTapsPerSec) return json({ ok: false, error: 'bad-run' }, 422);

  const name = cleanName(body.name, cfg.anon);
  const s = Math.round(score * 100) / 100;
  const main = await saveScore(env, request, waitUntil, game, cfg, pid, name, s, now);
  // 同時に書くランキング（例：今日＋歴代）。1回の送信で両方に記録する
  const also = {};
  for (const g2 of cfg.also || []) {
    const c2 = GAMES[g2];
    if (c2) also[g2] = await saveScore(env, request, waitUntil, g2, c2, pid, name, s, now);
  }
  return json({ ok: true, name, ...main, also });
}

// 1つのランキングに記録して、そのランキングでの順位・上位〇%・TOP100を返す
async function saveScore(env, request, waitUntil, game, cfg, pid, name, s, now) {
  const day = periodKey(cfg);
  const better = cfg.order === 'asc' ? 'excluded.score < rank_scores.score' : 'excluded.score > rank_scores.score';
  const old = await env.DB.prepare('SELECT score FROM rank_scores WHERE game = ? AND day = ? AND pid = ?').bind(game, day, pid).first('score');
  const improved = old == null || (cfg.order === 'asc' ? s < old : s > old);
  const myBest = improved ? s : old;
  await env.DB.prepare(
    `INSERT INTO rank_scores (game, day, pid, name, score, at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(game, day, pid) DO UPDATE SET
       name = excluded.name,
       at = CASE WHEN ${better} THEN excluded.at ELSE rank_scores.at END,
       score = CASE WHEN ${better} THEN excluded.score ELSE rank_scores.score END`
  ).bind(game, day, pid, name, s, now).run();

  // 人数表（0.5秒ごとの箱）を更新：自己ベストが変わったときだけ、古い箱を-1、新しい箱を+1
  if (improved) {
    const nb = bucketOf(s, cfg), ob = old == null ? null : bucketOf(old, cfg);
    if (ob !== nb) {
      const st = [env.DB.prepare('INSERT INTO rank_hist (game, period, b, n) VALUES (?, ?, ?, 1) ON CONFLICT(game, period, b) DO UPDATE SET n = n + 1').bind(game, day, nb)];
      if (ob !== null) st.push(env.DB.prepare('UPDATE rank_hist SET n = MAX(n - 1, 0) WHERE game = ? AND period = ? AND b = ?').bind(game, day, ob));
      await env.DB.batch(st);
    }
  }
  const pos = await percentile(env, game, day, cfg, myBest);

  // 新しいTOP100を作り直してキャッシュに入れる（送った本人にはすぐ反映された順位を返す）
  const top = await loadTop(env, game, day, cfg);
  waitUntil(putCache(request, game, { day, top }));
  const me = await short(pid);
  const idx = top.findIndex(r => r.key === me);
  return { day, rank: idx >= 0 ? top[idx].rank : null, best: myBest, pct: pos.pct, total: pos.total, top };
}

async function board({ request, env, waitUntil }) {
  const url = new URL(request.url);
  const game = url.searchParams.get('game') || '';
  const cfg = GAMES[game];
  if (!cfg) return json({ ok: false, error: 'bad-game' }, 400);
  const day = periodKey(cfg);
  const cache = caches.default;
  const hit = await cache.match(cacheKey(request, game));
  if (hit) {
    const d = await hit.clone().json().catch(() => null);
    if (d && d.day === day) return hit;  // 日付が変わったら古いキャッシュは使わない
  }
  const top = await loadTop(env, game, day, cfg);
  const res = boardResponse({ day, top });
  waitUntil(caches.default.put(cacheKey(request, game), res.clone()));
  return res;
}

async function loadTop(env, game, day, cfg) {
  const dir = cfg.order === 'asc' ? 'ASC' : 'DESC';
  const { results } = await env.DB.prepare(
    `SELECT pid, name, score FROM rank_scores WHERE game = ? AND day = ? ORDER BY score ${dir}, at ASC LIMIT ?`
  ).bind(game, day, TOP_N).all();
  const top = [];
  let prev = null, rank = 0;
  for (let i = 0; i < results.length; i++) {
    const r = results[i];
    if (r.score !== prev) { rank = i + 1; prev = r.score; }
    top.push({ rank, name: r.name, score: r.score, key: await short(r.pid) });
  }
  return top;
}

// 上位〇%：自分より上の箱の人数 ÷ 全体の人数（同じ箱の人は半分だけ上に数える）
async function percentile(env, game, day, cfg, score) {
  const b = bucketOf(score, cfg);
  const cmp = cfg.order === 'asc' ? '<' : '>';
  const r = await env.DB.prepare(
    `SELECT SUM(CASE WHEN b ${cmp} ? THEN n ELSE 0 END) AS above, SUM(CASE WHEN b = ? THEN n ELSE 0 END) AS same, SUM(n) AS total
     FROM rank_hist WHERE game = ? AND period = ?`
  ).bind(b, b, game, day).first();
  const total = r && r.total ? r.total : 1;
  const above = (r && r.above || 0) + Math.max(0, (r && r.same || 1) - 1) / 2;
  return { pct: Math.min(100, Math.max(1, Math.ceil((above + 1) / total * 100))), total };
}
function bucketOf(score, cfg) { return Math.floor(score / (cfg.bucket || 1)); }

function boardResponse(data) {
  return new Response(JSON.stringify({ ok: true, ...data }), {
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': `public, max-age=${CACHE_SECONDS}` },
  });
}
function cacheKey(request, game) {
  return new Request(new URL(`/api/rank/board?game=${encodeURIComponent(game)}`, request.url).toString(), { method: 'GET' });
}
async function putCache(request, game, data) {
  await caches.default.put(cacheKey(request, game), boardResponse(data));
}

// ---- 名前 ----
// 12文字まで。制御文字・< > は消す。NGワードを含むときは自動の名前に置きかえる。
const NG = ['ちんこ', 'ちんぽ', 'まんこ', 'うんこ', 'せっくす', 'おっぱい', 'しね', 'ころす', 'きちがい', 'がいじ', 'ちょん', 'しなじん',
  'fuck', 'shit', 'sex', 'penis', 'pussy', 'dick', 'cock', 'nigger', 'nigga', 'bitch', 'porn', 'rape'];
function cleanName(raw, anon = '名無しの一輪車乗り') {
  let n = String(raw || '').normalize('NFKC').replace(/[\p{Cc}\p{Cf}<>&"'`]/gu, '').replace(/\s+/g, ' ').trim();
  n = Array.from(n).slice(0, NAME_MAX).join('');
  if (!n) return anon;
  const flat = n.toLowerCase().replace(/[\s\p{P}\p{S}ー〜~_]/gu, '').replace(/[ァ-ヶ]/g, c => String.fromCharCode(c.charCodeAt(0) - 0x60));
  if (NG.some(w => flat.includes(w))) return anon;
  return n;
}

// ---- 小物 ----
function periodKey(cfg) { return cfg.period === 'daily' ? jstDay() : 'all'; }
function jstDay() { return new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10); }
function nowSec() { return Math.floor(Date.now() / 1000); }
function randomId() { const a = new Uint8Array(16); crypto.getRandomValues(a); return [...a].map(b => b.toString(16).padStart(2, '0')).join(''); }
async function short(pid) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('rank|' + pid));
  return [...new Uint8Array(buf)].slice(0, 4).map(b => b.toString(16).padStart(2, '0')).join('');
}
async function readJson(request) {
  const t = await request.text();
  if (t.length > 4000) return null;
  try { return JSON.parse(t); } catch { return null; }
}
function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}
