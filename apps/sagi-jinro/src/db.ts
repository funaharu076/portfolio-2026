// 集計アプリ（抜粋版）- データ層
//
// ★このファイルの外へ SQL を漏らさない。公開するのは下の関数だけ。
//   将来 SQLite を降りて JSONL 追記に切り替えるときも、ここだけ差し替えれば済む
//   （参加者30名・総行数40行・ピーク0.7 req/s なので、本来 SQLite は要らない規模）。
//
// ★node:sqlite の落とし穴（Node v26.7.0 で実測済み）と、その対処：
//   1. パラメータが足りなくても例外を投げず、黙って NULL を入れる（名前付き・位置とも）
//      → 対処：スキーマに NOT NULL を書く。これが唯一の実効的な防御で、
//        「INSERT 直後に changes === 1 を確かめる」は無意味（NULL が入った行も 1 を返す）。
//   2. db.transaction() と db.pragma() が存在しない
//      → 対処：BEGIN/COMMIT/ROLLBACK を自前で書く。PRAGMA は db.exec()。
//   3. 例外のあと BEGIN が開きっぱなしで残る
//      → 対処：必ず catch で ROLLBACK する。開いたまま次の BEGIN を打つと
//        「cannot start a transaction within a transaction」で以降が全部死ぬ。
//   4. UNIQUE 違反のエラーが code:'ERR_SQLITE_ERROR' / errcode:2067（better-sqlite3 と違う）
//      → 対処：エラーの形に依存せず、INSERT OR IGNORE + changes === 0 で判定する。
//   5. foreign_keys の既定が ON（better-sqlite3 は OFF）
//      → 対処：外部キー制約を張らない。張ると名簿の登録順のミスで INSERT が落ち、
//        しかもプレイヤー側のAPIは常に200を返すので気づけない。

import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { Player, TableConfig, VoteRecord, VoteSource } from "./types.js";

/** ★DB から読んだプレイヤー行。いまは Player と同じだが、呼び出し側の型を変えずに済むよう名前を残してある。 */
export type PlayerRow = Player;

export const DB_PATH = process.env.DB_PATH ?? "./data/app.sqlite";

let db: DatabaseSync;

/** 起動時に1回だけ呼ぶ。ディレクトリを作ってから開く（ボリュームのマウント直後は空）。 */
export function openDb(path: string = DB_PATH): DatabaseSync {
  mkdirSync(dirname(path), { recursive: true });
  db = new DatabaseSync(path);
  // WAL は使わない（永続ディスクとの相性リスクだけ増える。この負荷なら不要）
  db.exec("PRAGMA synchronous = FULL");
  migrate();
  return db;
}

function migrate(): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS tables (
      tableId           TEXT PRIMARY KEY,
      tableNo           INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS players (
      playerId    TEXT PRIMARY KEY,
      tableId     TEXT NOT NULL,
      displayName TEXT NOT NULL,
      attrA       TEXT,                    -- 未入力は NULL
      attrB       TEXT,                    -- 未入力は NULL
      status      TEXT NOT NULL DEFAULT 'playing'
                  CHECK (status IN ('playing','absent','observer')),
      claimedBy   TEXT                     -- この名前を選んだ端末。他の端末の入力は優先しない
    );

    -- ★append-only。上書きしない。どの入力を採用するかは、あとから決める（resolveVotes）。
    CREATE TABLE IF NOT EXISTS vote_events (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      playerId       TEXT NOT NULL,
      source         TEXT NOT NULL CHECK (source IN ('self','proxy','other-device')),
      aVote          TEXT,                 -- 未投票を許すので NULL 可
      bVotesJson     TEXT NOT NULL,        -- 0人でも '[]' が入る
      idempotencyKey TEXT NOT NULL UNIQUE,
      receivedAt     TEXT NOT NULL
    );

    -- ★決選投票。append-only。choice は選ばれた人の playerId。
    --   「該当者なし」は票ではなく進行役の判断なので、ここには入れない（runoff の状態側に持つ）。
    CREATE TABLE IF NOT EXISTS runoff_events (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      playerId       TEXT NOT NULL,
      source         TEXT NOT NULL CHECK (source IN ('self','proxy','other-device')),
      choice         TEXT NOT NULL,
      idempotencyKey TEXT NOT NULL UNIQUE,
      receivedAt     TEXT NOT NULL
    );

    -- ★key-value の小さな表。stage（表示の段階）・frozen（確定した結果）・
    --   rosterId（名簿の世代）などを持つ。セッションはここに入れない（→ host_sessions）。
    CREATE TABLE IF NOT EXISTS app_state (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    -- ★セッションを app_state の JSON 配列にしてはいけない。read-modify-write になり、
    --   2台が同時にログインすると片方が黙って消える
    --   （Set-Cookie は返り {ok:true} なので誰も気づかず、あとで初めて404に遭遇する）。
    CREATE TABLE IF NOT EXISTS host_sessions (
      sid       TEXT PRIMARY KEY,
      createdAt TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS ix_players_table ON players(tableId);
    CREATE INDEX IF NOT EXISTS ix_votes_player  ON vote_events(playerId, id);
    CREATE INDEX IF NOT EXISTS ix_runoff_player ON runoff_events(playerId, id);
  `);
}

// ─────────────────────────────────────────────────────────────
// 公開API（1）投票イベントの追記
// ─────────────────────────────────────────────────────────────

export interface AppendResult {
  /** false = 同じ冪等キーで既に入っている（二重送信）。呼び出し側は 200 を返すだけでよい。 */
  inserted: boolean;
  id: number | null;
}

/**
 * ★INSERT して返すだけ。照合も判定も一切しない（応答時間の差で内容が読めるのを防ぐ）。
 * ★source はサーバーが決めた値だけを受け取る。リクエストボディの値を渡してはいけない。
 */
export function appendVoteEvent(args: {
  playerId: string;
  source: VoteSource;
  aVote: string | null;
  bVotes: readonly string[];
  idempotencyKey: string;
}): AppendResult {
  // 冪等キーの重複は、エラーの形に依存せず changes で判定する
  const st = db.prepare(
    `INSERT OR IGNORE INTO vote_events
       (playerId, source, aVote, bVotesJson, idempotencyKey, receivedAt)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  const r = st.run(
    args.playerId,
    args.source,
    args.aVote,
    JSON.stringify([...args.bVotes]),
    args.idempotencyKey,
    new Date().toISOString(),
  );
  const inserted = Number(r.changes) === 1;
  return { inserted, id: inserted ? Number(r.lastInsertRowid) : null };
}

// ─────────────────────────────────────────────────────────────
// 公開API（2）投票イベントの読み出しと、現在値への解決
// ─────────────────────────────────────────────────────────────

export interface VoteEventRow {
  id: number;
  playerId: string;
  source: VoteSource;
  aVote: string | null;
  bVotes: string[];
  receivedAt: string;
}

export function listVoteEvents(): VoteEventRow[] {
  const rows = db.prepare(
    `SELECT id, playerId, source, aVote, bVotesJson, receivedAt
       FROM vote_events ORDER BY id ASC`,
  ).all() as unknown as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    id: Number(r.id),
    playerId: String(r.playerId),
    source: String(r.source) as VoteSource,
    aVote: r.aVote == null ? null : String(r.aVote),
    bVotes: safeParseArray(r.bVotesJson),
    receivedAt: String(r.receivedAt),
  }));
}

function safeParseArray(v: unknown): string[] {
  try {
    const p = JSON.parse(String(v));
    return Array.isArray(p) ? p.map(String) : [];
  } catch {
    return [];
  }
}

/**
 * append-only のイベント列を、判定側が食べる「現在値」に畳む。
 *
 * ★順序は id で決める。receivedAt は使わない（ミリ秒で同着するし、
 *   クライアント時刻が混じると逆転する）。
 * 規則：
 *   1. other-device は解決に一切参加しない（進行役の画面に出すだけ）
 *   2. proxy が1件以上あれば、そのうち id が最大のもの（進行役が最終権限）
 *   3. proxy が無ければ self のうち id が最大のもの（「入力し直す」で後勝ち）
 */
export function resolveVotes(events: readonly VoteEventRow[]): Record<string, VoteRecord> {
  const best = new Map<string, VoteEventRow>();
  for (const e of events) {
    if (e.source === "other-device") continue;
    const cur = best.get(e.playerId);
    if (!cur) { best.set(e.playerId, e); continue; }
    // proxy は self に無条件で勝つ。同じ source どうしなら id が大きいほうが勝つ
    const curIsProxy = cur.source === "proxy";
    const newIsProxy = e.source === "proxy";
    if (newIsProxy && !curIsProxy) best.set(e.playerId, e);
    else if (newIsProxy === curIsProxy && e.id > cur.id) best.set(e.playerId, e);
  }
  const out: Record<string, VoteRecord> = {};
  for (const [pid, e] of best) {
    out[pid] = { playerId: pid, source: e.source, aVote: e.aVote, bVotes: e.bVotes };
  }
  return out;
}

// ─────────────────────────────────────────────────────────────
// 決選投票（同数だった卓だけ、その卓の全員でもう一度）
// ─────────────────────────────────────────────────────────────

export interface RunoffEventRow {
  id: number;
  playerId: string;
  source: VoteSource;
  /** 選ばれた人の playerId。 */
  choice: string;
  receivedAt: string;
}

export function appendRunoffEvent(args: {
  playerId: string;
  source: VoteSource;
  choice: string;
  idempotencyKey: string;
}): AppendResult {
  const st = db.prepare(
    `INSERT OR IGNORE INTO runoff_events
       (playerId, source, choice, idempotencyKey, receivedAt)
     VALUES (?, ?, ?, ?, ?)`,
  );
  const r = st.run(args.playerId, args.source, args.choice, args.idempotencyKey, new Date().toISOString());
  const inserted = Number(r.changes) === 1;
  return { inserted, id: inserted ? Number(r.lastInsertRowid) : null };
}

export function listRunoffEvents(): RunoffEventRow[] {
  const rows = db.prepare(
    `SELECT id, playerId, source, choice, receivedAt FROM runoff_events ORDER BY id ASC`,
  ).all() as unknown as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    id: Number(r.id),
    playerId: String(r.playerId),
    source: String(r.source) as VoteSource,
    choice: String(r.choice),
    receivedAt: String(r.receivedAt),
  }));
}

/** ★resolveVotes と同じ規則。1人1票に畳む（入力し直しは後勝ち、proxy が self に勝つ）。 */
export function resolveRunoffVotes(events: readonly RunoffEventRow[]): Record<string, string> {
  const best = new Map<string, RunoffEventRow>();
  for (const e of events) {
    if (e.source === "other-device") continue;
    const cur = best.get(e.playerId);
    if (!cur) { best.set(e.playerId, e); continue; }
    const curIsProxy = cur.source === "proxy";
    const newIsProxy = e.source === "proxy";
    if (newIsProxy && !curIsProxy) best.set(e.playerId, e);
    else if (newIsProxy === curIsProxy && e.id > cur.id) best.set(e.playerId, e);
  }
  const out: Record<string, string> = {};
  for (const [pid, e] of best) out[pid] = e.choice;
  return out;
}

/** 解決に参加しなかった別端末からの入力。進行役の画面に出すためだけに使う。 */
export function listOtherDeviceEvents(events: readonly VoteEventRow[]): VoteEventRow[] {
  return events.filter((e) => e.source === "other-device");
}

// ─────────────────────────────────────────────────────────────
// 公開API（3）名簿の一括登録
// ─────────────────────────────────────────────────────────────

export interface RosterInput {
  tables: Array<{ tableNo: number }>;
  players: Array<{ tableId: string | null; displayName: string }>;
}

/**
 * ★これは「開始前にしか使わない全消去」である。本番中に押してはいけない。
 *
 * ★vote_events も必ず一緒に消す。消さないと、リハーサルの票が本番参加者の票として生き残る。
 *   理由：下の採番は毎回 p1 から振り直す。resolve.ts は「卓のプレイヤーIDの集合」で
 *   イベントを絞るだけなので、IDが再利用された瞬間、古いイベントが新しい名簿に完全にマッチする。
 *   リハーサルで p3 が投じた票は、本番で p3 になった参加者が投票していなければ
 *   resolveVotes（id 最大）に採用され、結果に混じってしまう。
 *
 * ★開始後に卓の設定だけ直したいときに、これを使ってはいけない（票が全部消える）。
 *
 * ★プレイヤーの tableId は null で登録してよい（卓は本人が開始直前に選ぶ）。
 */
export function replaceRoster(input: RosterInput): { tables: number; players: number; rosterId: string } {
  // ★node:sqlite には db.transaction() が無いので自前で書く。
  //   catch で必ず ROLLBACK すること。開いたまま抜けると以降の BEGIN が全部落ちる。
  const rosterId = randomUUID();
  db.exec("BEGIN");
  try {
    db.exec("DELETE FROM players");
    db.exec("DELETE FROM tables");
    db.exec("DELETE FROM vote_events");
    db.exec("DELETE FROM runoff_events");
    // ★app_state を丸ごと消さない。host_sessions は別テーブルなので巻き込まないが、
    //   ここで DELETE FROM app_state をやると将来キーが増えたときに道連れになる。
    setStateIn(STATE_STAGE, "HIDDEN");
    setStateIn(STATE_FROZEN, "");
    setStateIn(STATE_ROSTER_ID, rosterId);
    setStateIn(STATE_RUNOFF, "");
    const ins = db.prepare("INSERT INTO tables (tableId, tableNo) VALUES (?, ?)");
    for (const t of input.tables) {
      ins.run(`t${t.tableNo}`, t.tableNo);
    }
    const insP = db.prepare(
      "INSERT INTO players (playerId, tableId, displayName, attrA, attrB, status, claimedBy) VALUES (?, ?, ?, ?, ?, ?, ?)",
    );
    let n = 0;
    for (const p of input.players) {
      insP.run(`p${++n}`, p.tableId ?? "", p.displayName, null, null, "playing", null);
    }
    db.exec("COMMIT");
    return { tables: input.tables.length, players: n, rosterId };
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

// ─────────────────────────────────────────────────────────────
// 公開API（4）プレイヤーと卓の読み出し
// ─────────────────────────────────────────────────────────────

export function listPlayers(tableId?: string): PlayerRow[] {
  const rows = (tableId
    ? db.prepare("SELECT * FROM players WHERE tableId = ? ORDER BY playerId").all(tableId)
    : db.prepare("SELECT * FROM players ORDER BY playerId").all()
  ) as unknown as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    playerId: String(r.playerId),
    tableId: String(r.tableId),
    displayName: String(r.displayName),
    attrA: r.attrA == null ? null : String(r.attrA),
    attrB: r.attrB == null ? null : String(r.attrB),
    status: String(r.status) as Player["status"],
  }));
}

/** ★プレイヤーの画面へ返すのはこれだけ。attrA・attrB を絶対に含めない。 */
export function listPlayersPublic(tableId: string): Array<{ playerId: string; displayName: string }> {
  return listPlayers(tableId).map((p) => ({ playerId: p.playerId, displayName: p.displayName }));
}

export function listTables(): TableConfigRow[] {
  const rows = db.prepare("SELECT * FROM tables ORDER BY tableNo").all() as unknown as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    tableId: String(r.tableId),
    tableNo: Number(r.tableNo),
  }));
}

/** 読み出し用の卓の設定。 */
export type TableConfigRow = TableConfig;

/**
 * 端末の紐付け。名前を最初に選んだ端末のトークンを覚え、別のトークンでは書き換えさせない。
 * 別の端末からの入力は、本人の入力として扱わない（source: other-device）。
 */
export function claimPlayer(playerId: string, token: string): { ok: boolean; owner: string | null } {
  const row = db.prepare("SELECT claimedBy FROM players WHERE playerId = ?").get(playerId) as
    | Record<string, unknown> | undefined;
  if (!row) return { ok: false, owner: null };
  const owner = row.claimedBy == null ? null : String(row.claimedBy);
  if (owner === null) {
    db.prepare("UPDATE players SET claimedBy = ? WHERE playerId = ?").run(token, playerId);
    return { ok: true, owner: token };
  }
  return { ok: owner === token, owner };
}

export function ownerOf(playerId: string): string | null {
  const row = db.prepare("SELECT claimedBy FROM players WHERE playerId = ?").get(playerId) as
    | Record<string, unknown> | undefined;
  if (!row || row.claimedBy == null) return null;
  return String(row.claimedBy);
}

/**
 * 属性の記録。
 *
 * ★部分更新である。undefined =「触らない」、null =「明示的にクリア」。
 *   2列を無条件に上書きする実装にしてはいけない。進行役が片方だけ直すつもりで呼ぶと
 *   もう片方が消えて「未入力」に戻り、直したつもりで壊れる。
 *   同じ理由で、参加者がリロードしてやり直し、片方を入れずに送信したときに
 *   null で上書きされる事故も塞いでいる。
 */
export function setPlayerAttrs(
  playerId: string,
  attrA?: string | null,
  attrB?: string | null,
): void {
  const sets: string[] = [];
  const args: Array<string | number | null> = [];
  if (attrA !== undefined) { sets.push("attrA = ?"); args.push(attrA); }
  if (attrB !== undefined) { sets.push("attrB = ?"); args.push(attrB); }
  if (sets.length === 0) return;
  args.push(playerId);
  db.prepare(`UPDATE players SET ${sets.join(", ")} WHERE playerId = ?`).run(...args);
}

/** 進行役が欠席・観戦に倒すとき。 */
export function setPlayerStatus(playerId: string, status: Player["status"]): void {
  db.prepare("UPDATE players SET status = ? WHERE playerId = ?").run(status, playerId);
}

/** プレイヤーの卓を確定させる（本人が最初の画面で選ぶ）。 */
export function setPlayerTable(playerId: string, tableId: string): void {
  db.prepare("UPDATE players SET tableId = ? WHERE playerId = ?").run(tableId, playerId);
}

// ─────────────────────────────────────────────────────────────
// 公開API（5）アプリ状態（表示の段階・確定した結果・名簿の世代）とセッション
// ─────────────────────────────────────────────────────────────

export const STATE_STAGE = "stage";
export const STATE_FROZEN = "frozen";
export const STATE_ROSTER_ID = "rosterId";
/** ★そのステージに入った時刻。進行役のPCをリロードしても経過秒が0に戻らないようにする。 */
export const STATE_STAGE_SINCE = "stageSince";
/**
 * ★投票の世代。clearVotes() のたびに1つ上がる。
 *   端末はこれを localStorage に持ち、変わっていたら「送信済み」を捨てて入力に戻る。
 *   rosterId を使い回さないのは、名簿は残したまま投票だけ消すのがこの機能の目的だから。
 */
export const STATE_VOTES_GEN = "votesGen";
/** ★決選投票の状態（JSON）。stage とは独立したフラグ。 */
export const STATE_RUNOFF = "runoff";

/** ★BEGIN の内側からも呼べるように、トランザクションを張らない素の UPSERT にしてある。 */
function setStateIn(key: string, value: string): void {
  db.prepare(
    `INSERT INTO app_state (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(key, value);
}

export function getState(key: string): string | null {
  const row = db.prepare("SELECT value FROM app_state WHERE key = ?").get(key) as
    | Record<string, unknown> | undefined;
  if (!row || row.value == null) return null;
  const v = String(row.value);
  // 空文字は「消した」を表す（NOT NULL 制約があるので NULL は入れられない）
  return v === "" ? null : v;
}

export function setState(key: string, value: string | null): void {
  setStateIn(key, value ?? "");
}

/**
 * stage と frozen を同一トランザクションで書く。
 * 片方だけ書けた状態を残すと、「stage は結果表示なのに確定した結果が無い」という、
 * どの画面も想定していない状態が当日に出る。
 */
export function setStageAndFrozen(stage: string, frozenJson?: string | null): void {
  db.exec("BEGIN");
  try {
    setStateIn(STATE_STAGE, stage);
    if (frozenJson !== undefined) setStateIn(STATE_FROZEN, frozenJson ?? "");
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

/**
 * ★リハーサル用の全消し。投票・決選投票・属性と、確定した結果を消す。
 *
 * ★players / tables / claimedBy / rosterId は残す。これらを消すのは replaceRoster() の仕事で、
 *   端末の紐付けまで消えると、30台にもう一度名前を選び直してもらうことになる。
 * ★決選投票のフラグも必ず消す。残すと、画面と全端末が決選モードに貼り付く。
 * ★stage は HIDDEN に戻す。結果を消したのに表示中のままだと、画面が空の結果を映す。
 */
export function clearVotes(): { votes: number; runoffs: number } {
  db.exec("BEGIN");
  try {
    const n = (t: string) =>
      Number((db.prepare(`SELECT COUNT(*) AS c FROM ${t}`).get() as Record<string, unknown>).c ?? 0);
    const votes = n("vote_events");
    const runoffs = n("runoff_events");
    db.exec("DELETE FROM vote_events");
    db.exec("DELETE FROM runoff_events");
    // ★属性も消す。各端末は入力画面まで巻き戻るので入れ直してもらう前提で、
    //   残すと「入れ直さなかった人の前の周の値」が次の周に混ざる。
    //   ★displayName / tableId / claimedBy / status は消さない（端末の紐付けを生かす）。
    db.exec("UPDATE players SET attrA = NULL, attrB = NULL");
    setStateIn(STATE_STAGE, "HIDDEN");
    setStateIn(STATE_FROZEN, "");
    setStateIn(STATE_RUNOFF, "");
    setStateIn(STATE_VOTES_GEN, String(Number(getState(STATE_VOTES_GEN) ?? "0") + 1));
    db.exec("COMMIT");
    return { votes, runoffs };
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

export function addHostSession(sid: string): void {
  db.prepare("INSERT OR IGNORE INTO host_sessions (sid, createdAt) VALUES (?, ?)")
    .run(sid, new Date().toISOString());
}

export function hasHostSession(sid: string): boolean {
  return db.prepare("SELECT 1 FROM host_sessions WHERE sid = ?").get(sid) !== undefined;
}

export function clearHostSessions(): void {
  db.exec("DELETE FROM host_sessions");
}

export function pragmaValues(): Record<string, string> {
  const j = db.prepare("PRAGMA journal_mode").get() as Record<string, unknown>;
  const s = db.prepare("PRAGMA synchronous").get() as Record<string, unknown>;
  return { journal_mode: String(j.journal_mode), synchronous: String(s.synchronous) };
}

export function closeDb(): void {
  try { db?.close(); } catch { /* 二重クローズは無視 */ }
}
