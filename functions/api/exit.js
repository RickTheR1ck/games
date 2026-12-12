// POST /api/exit  … 研究用の離脱記録（1プレイにつき1回だけ届く）
// ゲームを始めたあと、どの工程まで進んだか・結果画面まで行ったか・何秒でやめたか・何回リトライしたかを記録する。
// 送られてくるのは匿名の数字だけ。名前・入力した文字・IPアドレス・端末の情報は保存しない。
// 保存先はランキングとは別の exits テーブル（ランキングの記録には一切さわらない）。
//
// 送られてくる形（JSON）:
//   {"g":"tako-wiener","s":"3-焼く","r":0,"t":42,"n":1}
//   g: ゲームのフォルダ名 / s: 最後にいた工程（番号-短い名前）/ r: 結果画面まで行ったら1
//   t: 始めてからやめるまで（結果画面に着くまで）の秒数 / n: そのページで何回目のリトライか（1回目は0）
const SLUG = /^[a-z0-9][a-z0-9-]{0,39}$/;
const STEP = /^\d{1,2}-[^\s<>"'&]{1,12}$/;

export async function onRequestPost({ request, env }) {
  if (!env.DB) return json({ ok: false, error: 'no-db' }, 503);

  const text = (await request.text()).slice(0, 300);
  let d;
  try { d = JSON.parse(text); } catch (e) { return json({ ok: false, error: 'bad-json' }, 400); }

  const game = String(d.g || '');
  const step = String(d.s || '');
  const done = d.r === 1 ? 1 : 0;
  const secs = Math.round(Number(d.t));
  const retries = Math.round(Number(d.n));
  if (!SLUG.test(game) || !STEP.test(step)) return json({ ok: false, error: 'bad-field' }, 400);
  if (!Number.isFinite(secs) || secs < 0 || secs > 3600) return json({ ok: false, error: 'bad-time' }, 400);
  if (!Number.isFinite(retries) || retries < 0 || retries > 999) return json({ ok: false, error: 'bad-retry' }, 400);

  // 日付は日本時間（あとで日ごとに集計しやすいように）
  const day = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);

  await env.DB.prepare('INSERT INTO exits (game, step, done, secs, retries, day) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(game, step, done, secs, retries, day).run();

  return json({ ok: true });
}

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
}
