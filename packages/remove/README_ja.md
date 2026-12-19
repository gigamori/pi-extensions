# @gigamori/pi-remove

pi coding agent 用の extension。`/remove` を追加し、**現在のセッションを完全に削除**する。あわせて、そのセッションの下で `subagent`、`skill-fork`、taskflow の `Agent` tool が作った**子・孫セッション**も削除する。

英語版: [README.md](README.md)

## 使い方

セッションを開き（たとえば `/resume`）、中身を確認してから実行する。

```
/remove
```

確認ダイアログは、結論と警告から始まる。削除されるセッションファイルの数（このセッションと子・孫セッション）、元に戻せないこと、別の pi プロセスや別のウィンドウでこのセッションを開いていても検出できないこと。その後に、名前（なければ最初の user メッセージの先頭）、削除される子・孫セッション（kind と goal。最大 20 件、超えた分は `+N more`）、lineage の照合で対応づけられなかったもの、最後にセッションファイルのパスが表示される。確認すると pi はそのセッションから離れ、旧セッションのファイルはセッションが終了した後で削除される。既定では新しい空のセッションへ切り替えて離れる。ホストは別の方法で離れることもある（[ホスト](#ホスト)を参照）。

ゴミ箱も取り消しもない。

## 削除されるもの

- 現在のセッションファイル。
- lineage で見つかったすべての子・孫セッション。`<セッションのディレクトリ>/subagents/`（孫は `subagents/subagents/`、以下同様）にある `.jsonl` で、そのファイル自身の `session-lineage` エントリが親を指しているもの。`kind` では絞らないので、将来ほかのパッケージが `subagents/` に置く種類も見つかる。

## 削除されないもの

- `/fork` や branch で作ったセッション。ヘッダには親が書かれているが、ここで見るのは lineage エントリ。
- `/handoff` の移動先セッション。`session-lineage` エントリは持つが通常のセッションディレクトリにあり、そこは探索しない。
- taskflow のセッション別状態ファイル `_projects/_state/<session id>.json`。このパッケージは taskflow を import せず、このファイルを読み書きしない。
- ディレクトリ。他の親と共有する `subagents/` も含む。
- pi-studio の checkpoint ref（`refs/pi-checkpoints/<id>`）。このパッケージにはそれを扱うコードがない。
- すでにモデル提供元や Claude Code に送られた内容。
- セッション自身が参照している（エントリ内の `childSessionPath` の値）が、探索で子として返らなかったファイル。ダイアログに食い違いとして表示するだけで、削除対象には加えない。

## 実行を拒否する場合

何も削除せず、理由を表示する（通知は `remove: Nothing was deleted.` で始まる）。

- ホストに UI がない（print・JSON モード）。確認を出せず、確認を省くフラグもない。
- エージェントが idle でない、またはメッセージが待機中。
- セッションにファイルがない（`--no-session`、メモリ上のみ）、またはまだ書き出されていない。
- 確認で「いいえ」を選んだ、または `session_before_switch` のハンドラが切り替えをキャンセルした（既定の経路だけ。`leaveSession` を渡すホストは `ctx.newSession` を通らないので、ホスト自身が呼ばない限り `session_before_switch` は参照されない）。
- ホストが `withSession` コールバックを実行せずにセッションを切り替えた。このとき元のセッションは残る。
- `leaveSession` を渡したホストが、セッションを閉じなかった（`cancelled: true`）、削除の手順を実行せずに戻った、またはセッションを閉じるのに失敗した。このとき元のセッションは残り、通知はセッションの切り替えではなくホストを名指しする。

## 動作

1. **計画。** セッションファイルから、各親の `subagents/` を 1 階層ずつ読む。各ファイルは先頭 8 行（最大 64 KB）だけ読み、ヘッダが session ヘッダで、最初の `session-lineage` エントリが正規化したパス（`path.resolve`。Windows では区切りを `\` に、大文字小文字は小文字に揃える）でその親を指していれば子とみなす。モデルは使わず、索引も作らないので、親ごとにそのフォルダの全ファイルの先頭を読み直す。
2. **確認。** `ctx.ui.confirm` で計画を見せる。
3. **離れてから削除。** 既定では、切り替えで旧セッションから離れる。`ctx.newSession({ withSession })` を呼ぶ。pi は旧セッションが `session_shutdown` を出して dispose された後に `withSession` を実行するので、終了処理がすでに消えたファイルへ書き込むことはない。削除は `withSession` の中で行い、結果は新しいセッションの `notify` で報告する。ホストはこの手順を `RemoveOptions.leaveSession` で差し替えられる（[ホスト](#ホスト)を参照）。その場合、削除はホストがセッションを閉じた後に呼ぶ `afterLeave` コールバックの中で行い、結果はホストが `afterLeave` に渡す `notify` で報告する。
4. **実行。** 子孫を先、セッション自身を最後に削除する。各 `unlink` の直前に確認すること:
   - 子は `<セッションのディレクトリ>/subagents/` の下にある
   - 通常ファイル（リンクやディレクトリではない）で、拡張子が `.jsonl`
   - 1 行目がまだ session ヘッダ

   すでに存在しないファイルは削除済みとして扱う。実行後、削除したと報告した全ファイルを `existsSync` で再確認し、残っていれば報告する。
5. **一部失敗。** 子孫のどれかが削除できなかった（ガードが止めた、または `unlink` が失敗した）場合、そのノードとすべての祖先（セッション自身を含む）は削除せず `Kept` として表示する。探索はセッションから lineage を下向きにたどるので、祖先を消すと残った子孫に到達できなくなるため。残ったセッションを `/resume` で開き、`/remove` をもう一度実行する。通知の 1 行目には件数（deleted、failed、kept）だけを置き、パスは含めない。パスと理由はその後に続く。

コマンドは `withSession` と `afterLeave` から例外を投げない。想定外の例外を含め、失敗はすべて報告に入る。

## ホスト

- **pi CLI（interactive）と RPC モード:** 対応。どちらも確認ダイアログに必要な UI context を持ち、pi の `newSession` は旧セッションを閉じた後に `withSession` を実行する。
- **print モード:** 拒否する（UI がない）。
- **その他のホスト:** `leaveSession` を渡さない限り、この extension は、旧セッションを閉じた後に `withSession` が実行されることに依存する。`withSession` を無視するホストでは元のセッションに触れず、コマンドがその旨を表示する。
- **`leaveSession` を渡すホスト:** factory に渡す。

  ```ts
  import { createRemoveExtension, type LeaveSession } from "@gigamori/pi-remove";

  const leaveSession: LeaveSession = async (ctx, afterLeave) => {
    // ctx のセッションを閉じ、shutdown が済むまで待つ
    await afterLeave((message, type) => showNotification(message, type));
    return { cancelled: false };
  };
  const factory = createRemoveExtension({ leaveSession });
  ```

  約束事:
  - `afterLeave(notify)` は、旧セッションが shutdown した後（`session_shutdown` を処理し、セッションを dispose した後）にだけ呼ぶ。それより前に呼ぶと、旧セッションの終了処理が、消したファイルを再作成することがある。
  - `afterLeave` は削除を実行し、渡された `notify` で報告する。報告の出し先はそこだけ。reject しない。
  - セッションから離れなかった場合は、`afterLeave` を呼ばずに `{ cancelled: true }` で resolve する。何も削除しない。
  - reject してよいのは、セッションから離れなかった場合だけ。`afterLeave` が実行された後の reject は、削除の手順の後のエラーとして、`afterLeave` に渡された `notify`（そのため `notify` は 2 回呼ばれうる）と `console.error` で報告される。旧 `ctx` は使わない。
  - セッションを閉じた後は、旧 `ctx` は無効になる。その後に使わない。

  `leaveSession` を渡さない場合の挙動は変わらない。`createRemoveExtension()` と default export は `ctx.newSession({ withSession })` を使い、pi CLI が読み込むのはこちら。
- **pi-studio（VS Code 拡張）:** セッションのタブを、タブの閉じるボタンと同じ手順で閉じ、close の完了を待ってから削除する `leaveSession` を渡す。新しいセッションへ切り替える代わりに、削除したセッションのタブが active だった場合、active なタブはその右隣、なければ左隣のタブへ移り、新しいセッションを開くのは、削除したセッションが唯一だった場合だけ。削除したセッションのタブが active でなかった場合、active なタブは変わらない。そのセッションを表示していた editor タブとブラウザのページは閉じる。結果は VS Code の通知に表示される。pi-studio-web-host は `leaveSession` を渡さず、既定の経路のまま。

## 制限

- 同じセッションファイルを別の pi プロセスや別のウィンドウで開いていても検出できない。そちらが後から追記すると、旧パスにヘッダのないファイルが再作成されることがある。
- 子の探索は `@gigamori/pi-child-session-core` が書く `session-lineage` エントリに依存する。このエントリがない子ファイルは見つからず、したがって削除されない。
- 1000 件規模のフォルダでの探索時間は計測していない。

### UNVERIFIED

- **claude-agent-sdk provider。** セッション別の状態は `session:<sessionId>` をキーにしており、provider 自身の `session_shutdown` ハンドラで解放される（`packages/claude-agent-sdk/index.ts`）。これはこのパッケージが何かを削除するより前に走る。provider は Claude Code に `persistSession: false` を渡すので、Claude Code 側の transcript は存在しないはず。Claude Code がこれらのセッションについて独自のデータを残すかは、実行時には確認していない。このパッケージはそこには触れない。
- **`/fork` と branch で作ったセッション** のうち、ヘッダの `parentSession` が今は存在しないファイルを指すもの。pi が画面でどう表示するかは確認していない。

## Peer dependencies

`@earendil-works/pi-coding-agent` は **peerDependency** で、ホストが提供する。このパッケージが使うのは型だけ。`@gigamori/pi-child-session-core` は通常の dependency で、lineage 探索を提供する。公開パッケージには `dist/`、`README.md`、`README_ja.md` を含める。

## Build / test

```
pnpm run build
pnpm run test
```

テストは `@gigamori/pi-child-session-core` をビルド済みの `dist/` 経由で import するので、先にそのパッケージをビルドする。
