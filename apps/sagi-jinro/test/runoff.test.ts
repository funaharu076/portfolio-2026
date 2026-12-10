// 決選投票の集計（src/runoff.ts）のテスト。
// ★結果を出す前の「数える」部分。ここが緩いと、他卓の票や自己投票が混じる。

import { test } from "node:test";
import assert from "node:assert/strict";

import { countRunoffVoters, isRunoffOpen, parseRunoff, tableOf, tallyRunoff } from "../src/runoff.js";
import type { RunoffState, RunoffTable } from "../src/runoff.js";

const TABLE: RunoffTable = {
  tableNo: 2,
  tableId: "t2",
  candidates: [
    { playerId: "p1", displayName: "A" },
    { playerId: "p2", displayName: "B" },
  ],
};
const IDS = new Set(["p1", "p2", "p3", "p4"]);

test("候補への票だけを数える", () => {
  const t = tallyRunoff(TABLE, IDS, { p3: "p1", p4: "p2" });
  assert.deepEqual(t, { p1: 1, p2: 1 });
});

test("★候補以外への票は数えない", () => {
  const t = tallyRunoff(TABLE, IDS, { p3: "p4" });
  assert.deepEqual(t, { p1: 0, p2: 0 });
});

test("★自分自身への票は数えない（本投票と同じ扱い）", () => {
  const t = tallyRunoff(TABLE, IDS, { p1: "p1", p3: "p1" });
  assert.deepEqual(t, { p1: 1, p2: 0 }, "自己投票だけが落ちること");
});

test("★他卓の人の票は数えない", () => {
  const t = tallyRunoff(TABLE, IDS, { p9: "p1", p3: "p1" });
  assert.deepEqual(t, { p1: 1, p2: 0 });
});

test("候補は0票でもキーが残る（画面に「0票」と出せる）", () => {
  const t = tallyRunoff(TABLE, IDS, {});
  assert.deepEqual(t, { p1: 0, p2: 0 });
});

test("★投票済みの人数は、その卓の人だけ数える（0票のまま締め切るのを見つける手段）", () => {
  assert.equal(countRunoffVoters(IDS, { p3: "p1", p9: "p2" }), 1);
  assert.equal(countRunoffVoters(IDS, {}), 0);
});

test("isRunoffOpen: closed になるまで true（進行役はこの間、先へ進められない）", () => {
  const base: RunoffState = { rev: 1, startedAt: "", endsAt: "", closed: false, tables: [TABLE] };
  assert.equal(isRunoffOpen(null), false);
  assert.equal(isRunoffOpen(base), true);
  assert.equal(isRunoffOpen({ ...base, closed: true }), false);
});

test("parseRunoff: 壊れた値・空文字では null を返して落ちない", () => {
  assert.equal(parseRunoff(null), null);
  assert.equal(parseRunoff(""), null);
  assert.equal(parseRunoff("{"), null);
  assert.equal(parseRunoff('{"rev":1}'), null, "tables が無ければ無効");
  const ok = parseRunoff('{"rev":2,"startedAt":"x","endsAt":"y","closed":true,"tables":[]}');
  assert.equal(ok!.rev, 2);
  assert.equal(ok!.closed, true);
});

test("tableOf: 自分の卓だけを引ける（他卓の候補名を取れない）", () => {
  const st: RunoffState = { rev: 1, startedAt: "", endsAt: "", closed: false, tables: [TABLE] };
  assert.equal(tableOf(st, "t2")!.tableNo, 2);
  assert.equal(tableOf(st, "t1"), null);
  assert.equal(tableOf(null, "t2"), null);
});
