// 集計アプリ（抜粋版）- 決選投票の状態
//
// ★表示の段階（stage）には足さない。段階を1つ増やすと、サーバー側の「進めるのは1段ずつ」
//   という楽観ロックの前提が崩れ、画面側の分岐も全部変わる。そして同数が起きなかった日には、
//   空振りの段階を本番で1回押すことになる。
//   だから段階とは独立したフラグにしてある。決選中も stage は動かさない。
//
// ★順序（ここが設計の要）
//     投票締切 → 同数の卓を検出 → 決選（制限時間つき）→ 締め切る → 結果を出す（ここで初めて凍結）
//   決選は結果を出す前に完結する。結果は決選のあとに決まるので、順序を逆にはできない。
//   締め切る前に結果を出せてしまうと、「同数のため該当者なし」が永久に凍結される。
//   そのガードはサーバー側に置いてある（この抜粋版には含めない）。

export interface RunoffTable {
  tableNo: number;
  tableId: string;
  candidates: Array<{ playerId: string; displayName: string }>;
  /** 進行役が手で入れた結果。未入力ならキーごと無い。null = 該当者なし。 */
  manual?: string | null;
}

export interface RunoffState {
  /** 状態が変わるたびに1つ上がる。端末のポーリングはこの数字だけを見る。 */
  rev: number;
  startedAt: string;
  /** 終了時刻。★サーバーが決めた時刻を配る。端末ごとに数えさせない。 */
  endsAt: string;
  closed: boolean;
  tables: RunoffTable[];
}

export function parseRunoff(raw: string | null): RunoffState | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<RunoffState>;
    if (!v || !Array.isArray(v.tables)) return null;
    return {
      rev: Number(v.rev ?? 0),
      startedAt: String(v.startedAt ?? ""),
      endsAt: String(v.endsAt ?? ""),
      closed: v.closed === true,
      tables: v.tables as RunoffTable[],
    };
  } catch {
    return null;
  }
}

/** 決選が「開いたまま」か。★これが true のあいだ、進行役は先へ進めない。 */
export function isRunoffOpen(st: RunoffState | null): boolean {
  return st !== null && st.closed !== true;
}

export function tableOf(st: RunoffState | null, tableId: string): RunoffTable | null {
  if (!st) return null;
  return st.tables.find((t) => t.tableId === tableId) ?? null;
}

/**
 * その卓の決選票を数える。
 *
 * ★数えないもの：候補以外への票／自分自身への票／その卓にいない人の票。
 *   自己投票は本投票と同じ扱い（無効）。
 */
export function tallyRunoff(
  table: RunoffTable,
  playerIdsOfTable: ReadonlySet<string>,
  choices: Readonly<Record<string, string>>,
): Record<string, number> {
  const candidateIds = new Set(table.candidates.map((c) => c.playerId));
  const tally: Record<string, number> = {};
  for (const id of candidateIds) tally[id] = 0;
  for (const [voterId, choice] of Object.entries(choices)) {
    if (!playerIdsOfTable.has(voterId)) continue;
    if (voterId === choice) continue;
    if (!candidateIds.has(choice)) continue;
    tally[choice] = (tally[choice] ?? 0) + 1;
  }
  return tally;
}

/** その卓で何人が投票を終えたか（進行役に出す。0票のまま締め切るのを防ぐ唯一の手段）。 */
export function countRunoffVoters(
  playerIdsOfTable: ReadonlySet<string>,
  choices: Readonly<Record<string, string>>,
): number {
  let n = 0;
  for (const voterId of Object.keys(choices)) if (playerIdsOfTable.has(voterId)) n++;
  return n;
}
