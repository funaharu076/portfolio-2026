#!/usr/bin/env bash
# 公開前の漏洩チェック（ローカル専用）。
# 禁止語リストはリポジトリの外（既定: ~/.config/portfolio-2026/）に置く。CI では動かさない（リストを公開できないため）。
#   forbidden.txt         … 氏名・固有名詞・パスなど（1行1語、UTF-8）
#   forbidden-numbers.txt … 個人の金額など（1行1数値。カンマなし）
# 使い方: scripts/leak-check.sh [対象ディレクトリ（既定: リポジトリのルート）]
set -u
LIST_DIR="${LEAK_LIST_DIR:-$HOME/.config/portfolio-2026}"
ROOT="$(cd "${1:-$(dirname "$0")/..}" && pwd)"
WORDS="$LIST_DIR/forbidden.txt"
NUMS="$LIST_DIR/forbidden-numbers.txt"
[ -f "$WORDS" ] || { echo "禁止語リストがありません: $WORDS" >&2; exit 2; }

cd "$ROOT" || exit 2
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
FILES="$TMP/files"

# 対象: git 追跡＋未追跡（.gitignore 済みは除く）。git が無ければ find
if git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  git ls-files -z --cached --others --exclude-standard >"$FILES"
else
  find . -type f -not -path './node_modules/*' -print0 >"$FILES"
fi

# 生成物（package-lock.json は hash に短い英単語が偶然入る）は語の検索から外す。数値・CP932 も同様に外す
tr '\0' '\n' <"$FILES" | grep -v -E '(^|/)package-lock\.json$' | tr '\n' '\0' >"$TMP/files-nolock"
FILES2="$TMP/files-nolock"
OUT="$TMP/out"; : >"$OUT"
report() { cat >>"$OUT"; } # 一致行を溜める（bash 3.2 でも動くよう、変数ではなくファイルで判定）

# 1) 語（UTF-8）：中身とファイル名
while IFS= read -r w; do
  [ -z "$w" ] && continue
  xargs -0 grep -I -n -F -e "$w" <"$FILES2" 2>/dev/null | sed "s|^|[語:$w] |" | report
  tr '\0' '\n' <"$FILES" | grep -F -e "$w" | sed "s|^|[ファイル名:$w] |" | report
done <"$WORDS"

# 2) 語（CP932＝Shift-JIS）：バイナリ扱いの CSV 向け
# ASCII だけの語は UTF-8 の検索で済むので、日本語を含む語だけ変換する（ASCII まで入れると hash などに誤一致する）
LC_ALL=C grep -v '^[ -~]*$' "$WORDS" | iconv -f UTF-8 -t CP932 >"$TMP/words-sjis" 2>/dev/null
if [ -s "$TMP/words-sjis" ]; then
  xargs -0 grep -a -l -F -f "$TMP/words-sjis" <"$FILES2" 2>/dev/null | sed 's|^|[CP932で一致] |' | report
fi

# 3) 個人の数値（単語境界。カンマ入りも見る）。1万・3万・10万のような丸い数字（有効桁2桁以下）は個人を特定しないので除く
if [ -f "$NUMS" ] && [ -s "$NUMS" ]; then
  grep -v -E '^[1-9][0-9]?0{3,}$' "$NUMS" >"$TMP/nums" || true
  NUMS="$TMP/nums"
  [ -s "$NUMS" ] || NUMS=/dev/null
  pat="$(sed 's/.*/\\b&\\b/' "$NUMS" | paste -sd'|' -)"
  patc="$(awk '{n=$0; s=""; while (length(n)>3) { s="," substr(n,length(n)-2) s; n=substr(n,1,length(n)-3) } print "\\b" n s "\\b"}' "$NUMS" | paste -sd'|' -)"
  xargs -0 grep -I -n -E -e "$pat" -e "$patc" <"$FILES2" 2>/dev/null | sed 's|^|[数値] |' | report
fi

# 4) 履歴のメタデータ（作者・コミッター）
if git rev-parse HEAD >/dev/null 2>&1; then
  echo "--- git の作者・コミッター（noreply 以外が混じっていないか目視）"
  git log --format='%an <%ae> / %cn <%ce>' | sort -u
fi

# 意図して載せている表記（LICENSE の著作権者名など）は、リポジトリ外の allow.txt（1行1正規表現。一致した行を除く）で外す
if [ -f "$LIST_DIR/allow.txt" ] && [ -s "$OUT" ]; then
  grep -v -E -f "$LIST_DIR/allow.txt" "$OUT" >"$OUT.f" || true
  mv "$OUT.f" "$OUT"
fi

if [ ! -s "$OUT" ]; then echo "OK: 禁止語・個人の数値は見つかりませんでした"; exit 0; fi
cat "$OUT"
echo "NG: $(wc -l <"$OUT" | tr -d ' ') 件。上の行を確認してください" >&2
exit 1
