// db.ts と resolve.ts のテスト。
// ★node:sqlite の実測された挙動（引数不足を黙ってNULLにする／例外のあとBEGINが残る）を
//   実際に踏んで、対処が効いていることを確かめる。

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  addHostSession, appendVoteEvent, claimPlayer, clearHostSessions, clearVotes, closeDb, getState,
  hasHostSession, listPlayers, listTables, listVoteEvents, openDb, replaceRoster, resolveVotes,
  setPlayerAttrs, setStageAndFrozen, setState,
  STATE_FROZEN, STATE_ROSTER_ID, STATE_RUNOFF, STATE_STAGE, STATE_VOTES_GEN,
} from "../src/db.js";
import type { VoteEventRow } from "../src/db.js";
import { resolveTable } from "../src/resolve.js";

function freshDb(): string {
  const dir = mkdtempSync(join(tmpdir(), "sagi-"));
  const path = join(dir, "t.sqlite");
  openDb(path);
  return dir;
}

function ev(id: number, playerId: string, source: VoteEventRow["source"], a: string | null, b: string[]): VoteEventRow {
  return { id, playerId, source, aVote: a, bVotes: b, receivedAt: "" };
}

// ---------------------------------------------------------------------------
// 同一 idempotencyKey の二重送信 → 行は1つ
//   ★最優先。UNIQUE違反のエラー型が better-sqlite3 と違う（ERR_SQLITE_ERROR / errcode 2067）ため、
//     判定を書き間違えても「常に200」に吸収されて永久に気づけない。
// ---------------------------------------------------------------------------
test("同じ冪等キーで2回送っても、行は1つしか増えない", () => {
  const dir = freshDb();
  try {
    const a = appendVoteEvent({ playerId: "p1", source: "self", aVote: "p2", bVotes: ["p3"], idempotencyKey: "K1" });
    const b = appendVoteEvent({ playerId: "p1", source: "self", aVote: "p2", bVotes: ["p3"], idempotencyKey: "K1" });
    assert.equal(a.inserted, true);
    assert.equal(b.inserted, false, "2回目は inserted=false になること");
    assert.equal(b.id, null);
    assert.equal(listVoteEvents().length, 1, "二重計上されないこと");
  } finally { closeDb(); rmSync(dir, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------------------
// NOT NULL が引数不足を止める
//   ★位置パラメータ `?` に統一しても、引数が足りなければ node:sqlite は例外を投げず
//     黙って NULL を入れる（実測）。防御は NOT NULL 制約のほうである。
// ---------------------------------------------------------------------------
test("node:sqlite は引数不足を黙ってNULLにするが、NOT NULL があれば止まる", () => {
  const d = new DatabaseSync(":memory:");

  // NOT NULL が無いと、引数が足りなくても INSERT が成功してしまう
  d.exec("CREATE TABLE loose (a TEXT, b TEXT)");
  d.prepare("INSERT INTO loose VALUES (?, ?)").run("x");
  const row = d.prepare("SELECT b FROM loose").get() as Record<string, unknown>;
  assert.equal(row.b, null, "NOT NULL が無いと黙ってNULLが入る（この挙動が前提）");

  // NOT NULL があれば、同じ書き方で例外になる
  d.exec("CREATE TABLE strict_ (a TEXT NOT NULL, b TEXT NOT NULL)");
  assert.throws(
    () => d.prepare("INSERT INTO strict_ VALUES (?, ?)").run("x"),
    /NOT NULL constraint failed/,
  );
  d.close();
});

test("vote_events は bVotesJson が欠けたら書けない（スキーマ側の防御）", () => {
  const dir = freshDb();
  try {
    const d = new DatabaseSync(join(dir, "t.sqlite"));
    assert.throws(
      () => d.prepare(
        "INSERT INTO vote_events (playerId, source, aVote, bVotesJson, idempotencyKey, receivedAt) VALUES (?,?,?,?,?,?)",
      ).run("p1", "self", null, /* bVotesJson を渡し忘れ */ ),
      /NOT NULL constraint failed/,
    );
    d.close();
  } finally { closeDb(); rmSync(dir, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------------------
// イベント列を現在値に解決する規則
// ---------------------------------------------------------------------------
test("self → self は後勝ち（「入力し直す」が効く）", () => {
  const r = resolveVotes([
    ev(1, "p1", "self", "p2", ["p3"]),
    ev(2, "p1", "self", "p4", ["p5"]),
  ]);
  assert.equal(r.p1!.aVote, "p4");
  assert.deepEqual(r.p1!.bVotes, ["p5"]);
});

test("self のあとに proxy が来たら proxy が勝つ（進行役が最終権限）", () => {
  const r = resolveVotes([
    ev(1, "p1", "self", "p2", []),
    ev(2, "p1", "proxy", "p9", ["p8"]),
  ]);
  assert.equal(r.p1!.source, "proxy");
  assert.equal(r.p1!.aVote, "p9");
});

test("proxy のあとに self が来ても proxy のまま（順序が逆でも勝つ）", () => {
  const r = resolveVotes([
    ev(1, "p1", "proxy", "p9", ["p8"]),
    ev(2, "p1", "self", "p2", []),
  ]);
  assert.equal(r.p1!.source, "proxy");
  assert.equal(r.p1!.aVote, "p9", "★self に上書きされないこと");
});

test("proxy → proxy は後勝ち（進行役の打ち間違い修正）", () => {
  const r = resolveVotes([
    ev(1, "p1", "proxy", "p9", []),
    ev(2, "p1", "proxy", "p7", ["p6"]),
  ]);
  assert.equal(r.p1!.aVote, "p7");
});

test("other-device は解決に一切参加しない", () => {
  const r = resolveVotes([
    ev(1, "p1", "self", "p2", ["p3"]),
    ev(2, "p1", "other-device", "p9", ["p9"]),
  ]);
  assert.equal(r.p1!.source, "self");
  assert.equal(r.p1!.aVote, "p2", "★別端末からの入力に上書きされないこと");
});

// ---------------------------------------------------------------------------
// resolveTable：イベントを卓で絞り、食い違いを警告として返す
// ---------------------------------------------------------------------------
test("resolveTable：属性は卓の設定で上書きされず、そのまま渡る", () => {
  const dir = freshDb();
  try {
    replaceRoster({ tables: [{ tableNo: 4 }], players: [{ tableId: null, displayName: "A" }] });
    setPlayerAttrs("p1", "x1", "y1");
    const cfg = listTables()[0]!;
    const rows = listPlayers().map((x) => ({ ...x, tableId: cfg.tableId }));
    const r = resolveTable(cfg, rows, []);
    assert.equal(r.input.players[0]!.attrA, "x1");
    assert.equal(r.input.players[0]!.attrB, "y1");
  } finally { closeDb(); rmSync(dir, { recursive: true, force: true }); }
});

test("resolveTable：未入力は null のまま（空文字や既定値に倒さない）", () => {
  const dir = freshDb();
  try {
    replaceRoster({ tables: [{ tableNo: 1 }], players: [{ tableId: null, displayName: "A" }] });
    const cfg = listTables()[0]!;
    const rows = listPlayers().map((x) => ({ ...x, tableId: cfg.tableId }));
    const r = resolveTable(cfg, rows, []);
    assert.equal(r.input.players[0]!.attrA, null);
    assert.equal(r.input.players[0]!.attrB, null);
  } finally { closeDb(); rmSync(dir, { recursive: true, force: true }); }
});

test("resolveTable：他の卓の人のイベントは混ざらず、卓にいない人への票は警告になる", () => {
  const dir = freshDb();
  try {
    replaceRoster({
      tables: [{ tableNo: 1 }, { tableNo: 2 }],
      players: [
        { tableId: "t1", displayName: "A" }, { tableId: "t1", displayName: "B" },
        { tableId: "t2", displayName: "C" },
      ],
    });
    const cfg = listTables()[0]!;
    const rows = listPlayers("t1");
    const events = [
      ev(1, "p1", "self", "p3", []),     // p3 は別の卓
      ev(2, "p3", "self", "p1", []),     // 別の卓の人のイベント
      ev(3, "p2", "other-device", "p1", []),
    ];
    const r = resolveTable(cfg, rows, events);
    assert.deepEqual(Object.keys(r.input.votes).sort(), ["p1"], "★他卓の票が混ざらないこと");
    assert.equal(r.warnings.length, 1, "卓にいない人を指す票は警告になること");
    assert.equal(r.otherDevice.length, 1, "別端末の入力は進行役に見せること");
  } finally { closeDb(); rmSync(dir, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------------------
// 例外の直後に次の書き込みが成功する
//   ★node:sqlite は例外のあと BEGIN を開いたまま残す（実測）。ROLLBACK を忘れると、
//     一斉送信中に1件例外が出た時点で以降の全書き込みが未コミットに吸い込まれ、
//     しかもプレイヤーAPIは常に200を返すので誰も気づけない。
// ---------------------------------------------------------------------------
test("replaceRoster が例外で落ちても、次の書き込みが通る（BEGINが残らない）", () => {
  const dir = freshDb();
  try {
    // tableNo に NOT NULL 違反を起こさせる（Number("x") = NaN → NULL）
    assert.throws(() => replaceRoster({
      tables: [{ tableNo: Number("x") }],
      players: [],
    }));
    // ★ここが本番。BEGIN が残っていると「cannot start a transaction within a transaction」で落ちる
    const r = replaceRoster({
      tables: [{ tableNo: 1 }],
      players: [{ tableId: null, displayName: "A" }],
    });
    assert.equal(r.tables, 1);
    assert.equal(r.players, 1);
  } finally { closeDb(); rmSync(dir, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------------------
// アプリ状態（表示の段階・確定した結果・名簿の世代）
// ---------------------------------------------------------------------------

test("getState / setState は往復する。空文字は null として読める", () => {
  const dir = freshDb();
  try {
    assert.equal(getState(STATE_STAGE), null, "未設定は null");
    setState(STATE_STAGE, "SHOWN");
    assert.equal(getState(STATE_STAGE), "SHOWN");
    setState(STATE_STAGE, "STAGE_1");
    assert.equal(getState(STATE_STAGE), "STAGE_1", "上書きできること");
    // ★スキーマが NOT NULL なので、消すときは空文字を入れて null として読ませる
    setState(STATE_FROZEN, null);
    assert.equal(getState(STATE_FROZEN), null);
  } finally { closeDb(); rmSync(dir, { recursive: true, force: true }); }
});

test("setStageAndFrozen は frozen を省略すると触らない（段階の移動で結果が消えない）", () => {
  // ★ここが壊れると、1段戻した瞬間に確定した結果が消え、画面が空になる。
  const dir = freshDb();
  try {
    setStageAndFrozen("STAGE_1", '{"revision":1}');
    setStageAndFrozen("STAGE_2");
    assert.equal(getState(STATE_STAGE), "STAGE_2");
    assert.equal(getState(STATE_FROZEN), '{"revision":1}', "★確定した結果は残ること");
  } finally { closeDb(); rmSync(dir, { recursive: true, force: true }); }
});

test("replaceRoster は vote_events も消し、段階・結果・世代を初期化する", () => {
  // ★これが唯一、リハーサルの票が本番参加者の票として生き残るのを防いでいる。
  //   playerId は毎回 p1 から振り直され、resolve は卓のIDの集合で絞るだけなので、
  //   古いイベントは新しい名簿に完全にマッチしてしまう。
  const dir = freshDb();
  try {
    const first = replaceRoster({ tables: [{ tableNo: 1 }],
                                  players: [{ tableId: "t1", displayName: "リハの人" }] });
    appendVoteEvent({ playerId: "p1", source: "self", aVote: "p1", bVotes: [], idempotencyKey: "k1" });
    setStageAndFrozen("SHOWN", '{"revision":9}');
    assert.equal(listVoteEvents().length, 1);

    const second = replaceRoster({ tables: [{ tableNo: 1 }],
                                   players: [{ tableId: "t1", displayName: "本番の人" }] });

    assert.equal(listVoteEvents().length, 0, "★リハの票が1件も残っていないこと");
    assert.equal(getState(STATE_STAGE), "HIDDEN", "★結果が出ないよう HIDDEN に戻ること");
    assert.equal(getState(STATE_FROZEN), null, "★確定した結果も捨てること");
    assert.notEqual(second.rosterId, first.rosterId, "★名簿の世代が変わること");
    assert.equal(getState(STATE_ROSTER_ID), second.rosterId);
    // 採番は p1 に戻る（だからこそ上の全消去が要る）
    assert.equal(listPlayers()[0]!.playerId, "p1");
  } finally { closeDb(); rmSync(dir, { recursive: true, force: true }); }
});

test("host_sessions は専用テーブル。2台が同時に入っても片方が消えない", () => {
  // ★app_state の JSON 配列にすると read-modify-write になり、
  //   2台が同時にログインしたとき、片方が黙って消える。
  const dir = freshDb();
  try {
    addHostSession("sid-a");
    addHostSession("sid-b");
    assert.ok(hasHostSession("sid-a"));
    assert.ok(hasHostSession("sid-b"), "★あとから入ったほうが先のを消さないこと");
    assert.ok(!hasHostSession("sid-x"));

    // ★名簿の貼り直しでログアウトしない（app_state を丸ごと消していたら落ちる）
    replaceRoster({ tables: [], players: [] });
    assert.ok(hasHostSession("sid-a"), "★名簿の貼り直しで自分がログアウトしないこと");

    clearHostSessions();
    assert.ok(!hasHostSession("sid-a"));
  } finally { closeDb(); rmSync(dir, { recursive: true, force: true }); }
});

test("setPlayerAttrs は部分更新。渡さなかった列は消えない", () => {
  // ★2列を無条件で上書きすると、片方だけ直したつもりでもう片方が null に潰れる。
  const dir = freshDb();
  try {
    replaceRoster({ tables: [{ tableNo: 1 }],
                    players: [{ tableId: "t1", displayName: "山田" }] });
    setPlayerAttrs("p1", "a1", "b1");

    setPlayerAttrs("p1", "a2");                   // attrA だけ直す
    let p = listPlayers()[0]!;
    assert.equal(p.attrA, "a2");
    assert.equal(p.attrB, "b1", "★attrB が消えていないこと");

    setPlayerAttrs("p1", undefined, "b2");        // attrB だけ直す
    p = listPlayers()[0]!;
    assert.equal(p.attrA, "a2", "★attrA が消えていないこと");
    assert.equal(p.attrB, "b2");

    setPlayerAttrs("p1", null);                   // null は「明示的に消す」
    assert.equal(listPlayers()[0]!.attrA, null);
    assert.equal(listPlayers()[0]!.attrB, "b2", "★null を渡した列だけが消えること");
  } finally { closeDb(); rmSync(dir, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------------------
// リハーサル用の全消し
//   ★replaceRoster との違いが本質。あちらは名簿ごと消して playerId を振り直すので、
//     30台に名前を選び直してもらうことになる。こちらは票だけ消して、端末の紐付けを残す。
// ---------------------------------------------------------------------------
test("clearVotes: 票・属性・決選・確定した結果が消え、名簿と端末の紐付けは残る", () => {
  const dir = freshDb();
  try {
    replaceRoster({
      tables: [{ tableNo: 1 }],
      players: [{ tableId: "t1", displayName: "A" }, { tableId: "t1", displayName: "B" }],
    });
    const before = getState(STATE_ROSTER_ID);
    claimPlayer("p1", "device-A");
    setPlayerAttrs("p1", "a1", "b1");
    appendVoteEvent({ playerId: "p1", source: "self", aVote: "p2", bVotes: [], idempotencyKey: "x1" });
    setStageAndFrozen("SHOWN", JSON.stringify({ revision: 3 }));
    setState(STATE_RUNOFF, JSON.stringify({ closed: false }));

    const n = clearVotes();

    assert.equal(n.votes, 1);
    assert.equal(listVoteEvents().length, 0, "票が消えること");
    assert.equal(getState(STATE_FROZEN), null, "確定した結果が消えること");
    assert.equal(getState(STATE_RUNOFF), null, "★決選フラグも消すこと（残すと画面が決選モードに貼り付く）");
    assert.equal(getState(STATE_STAGE), "HIDDEN", "待機に戻ること");
    assert.equal(getState(STATE_VOTES_GEN), "1", "世代が1つ上がること（端末はこれを見て巻き戻す）");

    assert.equal(listPlayers().length, 2, "★名簿は残ること");
    assert.equal(getState(STATE_ROSTER_ID), before, "★名簿の世代は変えないこと（端末の復元を壊さない）");
    const p1 = listPlayers().find((p) => p.playerId === "p1")!;
    // 各端末は入力画面まで巻き戻るので入れ直してもらう前提。残すと
    // 「入れ直さなかった人の前の周の値」が次の周に混ざって結果を汚す。
    assert.equal(p1.attrA, null, "★属性は消えること（前の周の残りが次の周に混ざらない）");
    assert.equal(p1.attrB, null, "★属性は消えること");
    assert.equal(p1.displayName, "A", "★名前は消さないこと");
    assert.equal(claimPlayer("p1", "device-B").owner, "device-A", "★端末の紐付けが残ること");

    assert.equal(clearVotes().votes, 0, "2回目でも落ちないこと");
    assert.equal(getState(STATE_VOTES_GEN), "2", "世代はそのつど上がること");
  } finally { closeDb(); rmSync(dir, { recursive: true, force: true }); }
});
