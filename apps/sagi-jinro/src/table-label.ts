// 集計アプリ（抜粋版）- 卓の表記
//
// ★DB の tableNo は INTEGER のまま変えない。表記だけを A〜E にする。
//   理由：名簿の取込・tableId（"t1"）・保存済みのスナップショットが
//   すべて数値に依存しており、直前に DB の型を触る価値がない。
//
// ★変えた理由：会場で口頭だと、卓番号と他の番号が混ざって通じない。
//   卓だけ英字にして衝突を外す。
//
// ★この関数がラベルの唯一の正本。クライアント側で 64+n を書かないこと。
//   書くと、卓が6つ以上になった日に直す場所が増える。

/** 卓番号 → 会場・手元・画面に出す表記（1→「卓A」、2→「卓B」…）。 */
export function tableLabel(tableNo: number): string {
  // ★範囲外を必ず弾く。卓が未確定のプレイヤーは tableId が空文字で、
  //   呼び出し側が tableNo:0 に落とす。ガードが無いと
  //   String.fromCharCode(64+0) が「卓@」になって画面に出る。
  if (!Number.isInteger(tableNo) || tableNo < 1 || tableNo > 26) return `卓 ${tableNo}`;
  return `卓${String.fromCharCode(64 + tableNo)}`;
}
