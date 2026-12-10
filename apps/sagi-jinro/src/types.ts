// 集計アプリ（抜粋版）- 共有型定義
//
// データの「形」だけを定義する。値の意味（ゲームの中身）は、この抜粋版には含めない。

/**
 * 入力の出どころ。
 * - self        本人の端末から
 * - proxy       進行役が代わりに入力
 * - other-device 本人とは別の端末から（解決には参加させず、進行役の画面に出すだけ）
 */
export type VoteSource = "self" | "proxy" | "other-device";

/** 卓に実在するプレイヤー。 */
export interface Player {
  playerId: string;
  tableId: string;
  displayName: string;
  /** プレイヤーごとに記録する属性その1。中身はこの抜粋版では扱わない。未入力は null。 */
  attrA: string | null;
  /** 属性その2。同上。 */
  attrB: string | null;
  status: "playing" | "absent" | "observer";
}

/** 1人ぶんの最新の投票内容（イベント列を解決したあとの現在値）。 */
export interface VoteRecord {
  playerId: string;
  source: VoteSource;
  /** 1名に投じる票（自分以外）。null=未投票。 */
  aVote: string | null;
  /** 0名以上に投じる票。 */
  bVotes: string[];
}

/** 卓ごとの設定。 */
export interface TableConfig {
  tableId: string;
  tableNo: number;
}

/**
 * 決選投票の結果（その卓ぶん）。
 *
 * ★TableInput の任意フィールドにしてあるのは、決選投票が「起きるか分からない」ものだから。
 *   同数が出なかった日は undefined のままで、下流の振る舞いは変わらない。
 * ★渡すのは「決選を締め切ったあと」だけ。開いている途中の集計を渡すと、
 *   途中経過で結果が確定し、それが凍結される。
 */
export interface RunoffInput {
  /** 決選の対象になった playerId。これが入っていることが「この卓は決選をやった」の印。 */
  candidates: string[];
  /** 決選票の集計（playerId -> 票数）。自分への票は除外済み。 */
  tally: Record<string, number>;
  /**
   * 進行役が手で入れた結果。undefined=未入力／null=該当者なし／string=この人。
   * 入っていれば票より優先する（端末の通信が揃わなくても進められる逃げ道）。
   */
  manual?: string | null;
}

/** 1卓ぶんの入力データ一式。 */
export interface TableInput {
  config: TableConfig;
  players: Player[]; // status を問わず全員
  votes: Record<string, VoteRecord>; // playerId -> VoteRecord
  /** 決選投票をやって締め切った卓だけ入る。 */
  runoff?: RunoffInput;
}
