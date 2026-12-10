// 集計アプリ（抜粋版）- 解決層
//
// DB の生データ（追記専用のイベント＋プレイヤー行）を、判定側が食べる TableInput に畳む。
// 判定を純粋関数のまま保つため、入力の食い違いの検出は「必ずここで」行う。
// 食い違いは判定を止めず、進行役の画面に警告として出すだけにしている。

import type { PlayerRow, TableConfigRow, VoteEventRow } from "./db.js";
import { listOtherDeviceEvents, resolveVotes } from "./db.js";
import type { Player, RunoffInput, TableInput, VoteRecord } from "./types.js";
import { tableLabel } from "./table-label.js";

export interface ResolvedTable {
  input: TableInput;
  /** 判定は止めないが、進行役の画面に出すもの。 */
  warnings: string[];
  /** 解決に参加しなかった別端末からの入力（進行役の一覧用）。 */
  otherDevice: VoteEventRow[];
}

export function resolveTable(
  cfg: TableConfigRow,
  playersOfTable: readonly PlayerRow[],
  allEvents: readonly VoteEventRow[],
  /**
   * ★決選投票を「締め切ったあと」の卓だけ渡す。
   *   開いている途中の集計を渡すと、途中経過で結果が確定して凍結される。
   */
  runoff?: RunoffInput,
): ResolvedTable {
  // ★イベントは「その卓のプレイヤーID」で絞る。名簿を貼り直すと採番が振り直されるので、
  //   古いイベントが新しい名簿に当たらないよう、db.ts の replaceRoster がイベントごと消している。
  const ids = new Set(playersOfTable.map((p) => p.playerId));
  const events = allEvents.filter((e) => ids.has(e.playerId));
  const votes: Record<string, VoteRecord> = resolveVotes(events);

  const players: Player[] = playersOfTable.map((p) => ({ ...p }));

  const warnings: string[] = [];

  // 1名に投じる票が、その卓にいない人を指している場合
  for (const [pid, v] of Object.entries(votes)) {
    if (v.aVote && !ids.has(v.aVote)) {
      warnings.push(`${tableLabel(cfg.tableNo)}：${nameOf(players, pid)} の票が、この卓にいない人を指しています`);
    }
  }

  const input: TableInput = {
    config: { tableId: cfg.tableId, tableNo: cfg.tableNo },
    players,
    votes,
    ...(runoff ? { runoff } : {}),
  };

  return { input, warnings, otherDevice: listOtherDeviceEvents(events) };
}

function nameOf(players: readonly Player[], playerId: string): string {
  return players.find((p) => p.playerId === playerId)?.displayName ?? playerId;
}
