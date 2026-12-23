---------------------------- MODULE LedgerSync ----------------------------
(***************************************************************************)
(* local-first-ledger の v0.4.0 明細同期を有界にモデル化する。             *)
(*                                                                         *)
(* 実装の対応:                                                             *)
(* - 明細は親 Map のキーを残し、子フィールドを個別に更新する               *)
(*   (src/ledger/document.ts, src/ledger/entry-map.ts)                     *)
(* - フィールド編集は端末ごとの rev を 1 増やす                             *)
(* - 削除は親キーを消さず、削除時点の rev スナップショットを墓石へ書く     *)
(* - 表示: 墓石が無い、または現在の rev が墓石をいずれかの成分で上回る     *)
(* - 同一フィールドの並行 set は大きい clientID が残る（Yjs Map）           *)
(* - 因果的に後の set は後勝ち                                             *)
(* - 中継は opaque 更新を配る。到着順の入れ替え・重複・遅延を許す          *)
(*                                                                         *)
(* NaiveHide = TRUE のときは、墓石があれば rev を見ずに非表示にする。      *)
(* これは rev を見ない削除の反例実験用であり、本検証では FALSE にする。    *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets, TLC

CONSTANTS Devices, EntryFields, AmountVals, MemoVals, MaxOps,
          NaiveHide, InitAmount, InitMemo, LowDevice, HighDevice

ASSUME Devices = {LowDevice, HighDevice}
ASSUME LowDevice # HighDevice
ASSUME EntryFields = {"amount", "memo"}
ASSUME AmountVals \subseteq Nat /\ InitAmount \in AmountVals
ASSUME InitMemo \in MemoVals
ASSUME MaxOps \in Nat
ASSUME NaiveHide \in BOOLEAN

\* テストと同じく、並行 set では大きい clientID 側が残る。
ClientId == [d \in Devices |-> IF d = HighDevice THEN 22 ELSE 11]

None == "none"
Seed == "seed"

FieldVals(f) == IF f = "amount" THEN AmountVals ELSE MemoVals

ZeroRev == [d \in Devices |-> 0]
ZeroVV == [d \in Devices |-> 0]

SeedStamp == [writer |-> Seed, ctx |-> ZeroVV]

WriterRank(w) ==
  IF w = None \/ w = Seed THEN 0 ELSE ClientId[w]

VVLe(a, b) == \A d \in Devices : a[d] <= b[d]

HappensBefore(s, t) == VVLe(s.ctx, t.ctx) /\ s.ctx # t.ctx

Concurrent(s, t) == ~VVLe(s.ctx, t.ctx) /\ ~VVLe(t.ctx, s.ctx)

LaterStamp(s, t) ==
  IF HappensBefore(s, t) THEN t
  ELSE IF HappensBefore(t, s) THEN s
  ELSE IF WriterRank(s.writer) > WriterRank(t.writer) THEN s
  ELSE IF WriterRank(t.writer) > WriterRank(s.writer) THEN t
  ELSE s

RevDominates(current, tomb) ==
  \E d \in Devices : current[d] > tomb[d]

MergeRev(a, b) == [d \in Devices |-> IF a[d] >= b[d] THEN a[d] ELSE b[d]]

MergeVV(a, b) == [d \in Devices |-> IF a[d] >= b[d] THEN a[d] ELSE b[d]]

VARIABLES
  fieldVal, fieldStamp, rev, tombPresent, tombRev, tombStamp,
  vv, ops, msgs, pending, issuedEdits, issuedDeletes

crdtVars == <<fieldVal, fieldStamp, rev, tombPresent, tombRev, tombStamp, vv>>
vars == <<crdtVars, ops, msgs, pending, issuedEdits, issuedDeletes>>

LocalStatePrime(d) ==
  [ fieldVal |-> fieldVal'[d],
    fieldStamp |-> fieldStamp'[d],
    rev |-> rev'[d],
    tombPresent |-> tombPresent'[d],
    tombRev |-> tombRev'[d],
    tombStamp |-> tombStamp'[d],
    vv |-> vv'[d] ]

Visible(d) ==
  IF NaiveHide
  THEN ~tombPresent[d]
  ELSE IF ~tombPresent[d]
       THEN TRUE
       ELSE RevDominates(rev[d], tombRev[d])

VisibleState(d) ==
  [ visible |-> Visible(d),
    amount |-> fieldVal[d]["amount"],
    memo |-> fieldVal[d]["memo"] ]

CaughtUp == \A d \in Devices : pending[d] = {}

Converged ==
  \A d1, d2 \in Devices : VisibleState(d1) = VisibleState(d2)

TypeOK ==
  /\ \A d \in Devices :
       /\ fieldVal[d]["amount"] \in AmountVals
       /\ fieldVal[d]["memo"] \in MemoVals
       /\ fieldStamp[d]["amount"].writer \in Devices \cup {Seed}
       /\ fieldStamp[d]["memo"].writer \in Devices \cup {Seed}
       /\ rev[d] \in [Devices -> Nat]
       /\ tombPresent[d] \in BOOLEAN
       /\ tombRev[d] \in [Devices -> Nat]
       /\ tombStamp[d].writer \in Devices \cup {Seed, None}
       /\ vv[d] \in [Devices -> Nat]
       /\ ops[d] \in 0..MaxOps
       /\ pending[d] \subseteq msgs
  /\ \A m \in msgs :
       /\ m.fieldVal["amount"] \in AmountVals
       /\ m.fieldVal["memo"] \in MemoVals
  /\ \A e \in issuedEdits :
       /\ e.dev \in Devices
       /\ e.field \in EntryFields
       /\ e.val \in FieldVals(e.field)
  /\ \A del \in issuedDeletes :
       /\ del.dev \in Devices
       /\ del.snap \in [Devices -> Nat]

Init ==
  /\ fieldVal = [d \in Devices |-> [amount |-> InitAmount, memo |-> InitMemo]]
  /\ fieldStamp = [d \in Devices |-> [f \in EntryFields |-> SeedStamp]]
  /\ rev = [d \in Devices |-> ZeroRev]
  /\ tombPresent = [d \in Devices |-> FALSE]
  /\ tombRev = [d \in Devices |-> ZeroRev]
  /\ tombStamp = [d \in Devices |-> [writer |-> None, ctx |-> ZeroVV]]
  /\ vv = [d \in Devices |-> ZeroVV]
  /\ ops = [d \in Devices |-> 0]
  /\ msgs = {}
  /\ pending = [d \in Devices |-> {}]
  /\ issuedEdits = {}
  /\ issuedDeletes = {}

BumpVV(d) == [vv EXCEPT ![d][d] = @ + 1]

Broadcast(d) ==
  LET m == LocalStatePrime(d)
  IN /\ msgs' = msgs \cup {m}
     /\ pending' = [r \in Devices |-> IF r = d THEN pending[r] ELSE pending[r] \cup {m}]

Edit(d, f, v) ==
  /\ ops[d] < MaxOps
  /\ f \in EntryFields
  /\ v \in FieldVals(f)
  /\ v # fieldVal[d][f]
  /\ vv' = BumpVV(d)
  /\ fieldVal' = [fieldVal EXCEPT ![d][f] = v]
  /\ fieldStamp' = [fieldStamp EXCEPT ![d][f] = [writer |-> d, ctx |-> vv'[d]]]
  /\ rev' = [rev EXCEPT ![d][d] = @ + 1]
  /\ ops' = [ops EXCEPT ![d] = @ + 1]
  /\ issuedEdits' = issuedEdits \cup {[dev |-> d, field |-> f, val |-> v, ctx |-> vv'[d]]}
  /\ UNCHANGED <<tombPresent, tombRev, tombStamp, issuedDeletes>>
  /\ Broadcast(d)

Delete(d) ==
  /\ ops[d] < MaxOps
  /\ vv' = BumpVV(d)
  /\ tombPresent' = [tombPresent EXCEPT ![d] = TRUE]
  /\ tombRev' = [tombRev EXCEPT ![d] = rev[d]]
  /\ tombStamp' = [tombStamp EXCEPT ![d] = [writer |-> d, ctx |-> vv'[d]]]
  /\ ops' = [ops EXCEPT ![d] = @ + 1]
  /\ issuedDeletes' = issuedDeletes \cup {[dev |-> d, ctx |-> vv'[d], snap |-> rev[d]]}
  /\ UNCHANGED <<fieldVal, fieldStamp, rev, issuedEdits>>
  /\ Broadcast(d)

MergeField(d, m, f) ==
  LET winner == LaterStamp(fieldStamp[d][f], m.fieldStamp[f])
  IN IF winner = m.fieldStamp[f]
     THEN m.fieldVal[f]
     ELSE fieldVal[d][f]

MergeTombWinsRemote(d, m) ==
  /\ m.tombPresent
  /\ \/ ~tombPresent[d]
     \/ LaterStamp(tombStamp[d], m.tombStamp) = m.tombStamp

Deliver(d, m) ==
  /\ m \in msgs
  /\ fieldVal' = [fieldVal EXCEPT ![d] =
        [f \in EntryFields |-> MergeField(d, m, f)]]
  /\ fieldStamp' = [fieldStamp EXCEPT ![d] =
        [f \in EntryFields |-> LaterStamp(fieldStamp[d][f], m.fieldStamp[f])]]
  /\ rev' = [rev EXCEPT ![d] = MergeRev(rev[d], m.rev)]
  /\ tombPresent' = [tombPresent EXCEPT ![d] = tombPresent[d] \/ m.tombPresent]
  /\ tombRev' = [tombRev EXCEPT ![d] =
        IF MergeTombWinsRemote(d, m) THEN m.tombRev ELSE tombRev[d]]
  /\ tombStamp' = [tombStamp EXCEPT ![d] =
        IF MergeTombWinsRemote(d, m) THEN m.tombStamp ELSE tombStamp[d]]
  /\ vv' = [vv EXCEPT ![d] = MergeVV(vv[d], m.vv)]
  /\ pending' = [pending EXCEPT ![d] = @ \ {m}]
  /\ UNCHANGED <<ops, msgs, issuedEdits, issuedDeletes>>

Next ==
  \/ \E d \in Devices :
       \/ \E f \in EntryFields : \E v \in FieldVals(f) : Edit(d, f, v)
       \/ Delete(d)
  \/ \E d \in Devices : \E m \in msgs : Deliver(d, m)

Spec == Init /\ [][Next]_vars

ObservedEdit(e) ==
  \E del \in issuedDeletes : HappensBefore(
      [writer |-> e.dev, ctx |-> e.ctx],
      [writer |-> del.dev, ctx |-> del.ctx])

ConcurrentEditDelete ==
  \E e \in issuedEdits :
    \E del \in issuedDeletes :
      /\ e.dev # del.dev
      /\ Concurrent([writer |-> e.dev, ctx |-> e.ctx],
                    [writer |-> del.dev, ctx |-> del.ctx])
      /\ ~ObservedEdit(e)

OtherEditOnSameField(e) ==
  \E o \in issuedEdits :
    /\ o # e
    /\ o.field = e.field

EditWinsOverDelete ==
  CaughtUp /\ ConcurrentEditDelete =>
    \A d \in Devices :
      /\ Visible(d)
      /\ \A e \in issuedEdits :
           /\ ~ObservedEdit(e)
           /\ ~OtherEditOnSameField(e)
           /\ \E del \in issuedDeletes :
                /\ e.dev # del.dev
                /\ Concurrent([writer |-> e.dev, ctx |-> e.ctx],
                              [writer |-> del.dev, ctx |-> del.ctx])
           => fieldVal[d][e.field] = e.val

ConvergenceWhenCaughtUp ==
  CaughtUp => Converged

\* 重複配送は Deliver が msgs 全体から選べることで表す。
\* 到着順の入れ替えは pending の任意要素を配ることで表す。
\* 遅延は pending に残ったまま他の操作が進めることで表す。
=============================================================================
