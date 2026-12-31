------------------------------ MODULE Factory ------------------------------
\* One task on an unattended line (ADR 0052, ADR 0056): the room keeps it, a
\* builder builds it, verifiers judge it, and the lead can set it aside. A run
\* takes up to 40 minutes, so anything can happen to the task meanwhile. Any
\* message can be lost on its way there or back, and a worker can be killed and
\* started again. The code: src/room/task-ops.ts and src/client/work.ts.
\*
\* A commit is a number, given out in order. A revision counts the task's moves.
EXTENDS Naturals, FiniteSets

CONSTANTS
    Verifiers,
    Runs,        \* the runs a worker gives one task, or one commit
    Trouble,     \* how many messages are lost, workers killed and tasks parked
    Break        \* the rules that are switched off, to see each promise break

VARIABLES
    state,       \* "open", "claimed", "done", "verified" or "parked"
    commit,      \* what the owner's evidence names; 0 is nothing
    rev,         \* the task's revision
    by,          \* who verified it
    does,        \* what a worker is doing: "nothing", "holds", "runs" or "tells"
    saw,         \* the revision it was at when the worker took it up
    on,          \* the commit it is judging, or has built
    owes,        \* the move it has to tell the room: "none", "done", "release", "pass" or "fail"
    runs,        \* runs used: the builder's on the task, a verifier's on each commit
    made,        \* commits so far
    since,       \* the revision the builder built its last commit at
    judged,      \* the commits that passed each verifier's own judgement
    failed,      \* and those that did not
    trouble

vars == <<state, commit, rev, by, does, saw, on, owes, runs, made, since, judged, failed, trouble>>
task == <<state, commit, rev, by>>
verdicts == <<since, judged, failed>>

B == "builder"
Workers == {B} \cup Verifiers
Commits == 0..(Runs + Trouble)

Init ==
    /\ state = "open" /\ commit = 0 /\ rev = 1 /\ by = "nobody"
    /\ does = [w \in Workers |-> "nothing"] /\ saw = [w \in Workers |-> 0] /\ on = [w \in Workers |-> 0]
    /\ owes = [w \in Workers |-> "none"] /\ runs = [w \in Workers |-> [c \in Commits |-> 0]]
    /\ made = 0 /\ since = 0 /\ judged = [v \in Verifiers |-> {}] /\ failed = [v \in Verifiers |-> {}] /\ trouble = 0

Idle(w) == does[w] = "nothing" /\ owes[w] = "none"
\* The builder's runs are the task's, whatever it commits.
Used(w) == runs[w][IF w = B THEN 0 ELSE on[w]]

--------------------------------------------------------------------------
\* The builder

\* It takes an open task. If the answer is lost, it finds that it holds the task when it looks again.
Claim(heard) ==
    /\ Idle(B) /\ state = "open" /\ runs[B][0] < Runs
    /\ state' = "claimed" /\ rev' = rev + 1
    /\ IF heard THEN does' = [does EXCEPT ![B] = "holds"] /\ saw' = [saw EXCEPT ![B] = rev + 1]
                ELSE UNCHANGED <<does, saw>>
    /\ trouble' = trouble + (IF heard THEN 0 ELSE 1)
    /\ UNCHANGED <<commit, by, on, owes, runs, made, verdicts>>

\* It takes up a task it already holds: one that was sent back, or that it held when it stopped.
Resume ==
    /\ Idle(B) /\ state = "claimed" /\ "never_resumes" \notin Break
    /\ does' = [does EXCEPT ![B] = "holds"] /\ saw' = [saw EXCEPT ![B] = rev]
    /\ UNCHANGED <<task, on, owes, runs, made, verdicts, trouble>>

StartBuild ==
    /\ does[B] = "holds" /\ runs[B][0] < Runs
    /\ does' = [does EXCEPT ![B] = "runs"] /\ runs' = [runs EXCEPT ![B][0] = @ + 1]
    /\ UNCHANGED <<task, saw, on, owes, made, verdicts, trouble>>

\* The check passes, and the builder owes the room its commit.
Built ==
    /\ does[B] = "runs" /\ made' = made + 1
    /\ on' = [on EXCEPT ![B] = made + 1] /\ since' = saw[B]
    /\ owes' = [owes EXCEPT ![B] = "done"] /\ does' = [does EXCEPT ![B] = "tells"]
    /\ UNCHANGED <<task, saw, runs, judged, failed, trouble>>

\* It fails. The builder tries again while it has runs left.
NotBuilt ==
    /\ does[B] = "runs" /\ made' = made + 1 /\ does' = [does EXCEPT ![B] = "holds"]
    /\ UNCHANGED <<task, saw, on, owes, runs, verdicts, trouble>>

GiveUp ==
    /\ does[B] = "holds" /\ runs[B][0] = Runs
    /\ owes' = [owes EXCEPT ![B] = "release"] /\ does' = [does EXCEPT ![B] = "tells"]
    /\ UNCHANGED <<task, saw, on, runs, made, verdicts, trouble>>

--------------------------------------------------------------------------
\* A verifier

StartJudging(v) ==
    /\ Idle(v) /\ state = "done" /\ runs[v][commit] < Runs
    /\ does' = [does EXCEPT ![v] = "runs"] /\ on' = [on EXCEPT ![v] = commit] /\ saw' = [saw EXCEPT ![v] = rev]
    /\ runs' = [runs EXCEPT ![v][commit] = @ + 1]
    /\ UNCHANGED <<task, owes, made, verdicts, trouble>>

Judge(v, pass) ==
    /\ does[v] = "runs" /\ does' = [does EXCEPT ![v] = "tells"]
    /\ owes' = [owes EXCEPT ![v] = IF pass THEN "pass" ELSE "fail"]
    /\ judged' = IF pass THEN [judged EXCEPT ![v] = @ \cup {on[v]}] ELSE judged
    /\ failed' = IF pass THEN failed ELSE [failed EXCEPT ![v] = @ \cup {on[v]}]
    /\ UNCHANGED <<task, saw, on, runs, made, since, trouble>>

--------------------------------------------------------------------------
\* Telling the room. The room takes a move only on the revision the worker saw.

Same(w) == rev = saw[w] \/ (w # B /\ "any_revision" \in Break)
Takes(w) ==
    /\ Same(w)
    /\ CASE owes[w] \in {"done", "release"} -> state = "claimed"
         [] owes[w] \in {"pass", "fail"}    -> state = "done"
         [] OTHER                            -> FALSE
Apply(w) ==
    IF Takes(w)
    THEN /\ state' = CASE owes[w] = "done" -> "done" [] owes[w] = "release" -> "open"
                       [] owes[w] = "pass" -> "verified" [] owes[w] = "fail" -> "claimed"
         /\ commit' = CASE owes[w] = "done" -> on[w] [] owes[w] = "release" -> 0 [] OTHER -> commit
         /\ by' = IF owes[w] = "pass" THEN w ELSE by
         /\ rev' = rev + 1
    ELSE UNCHANGED task
Told(w) == owes' = [owes EXCEPT ![w] = "none"] /\ does' = [does EXCEPT ![w] = "nothing"]
\* What it owes is kept on disk until the room has answered, and said again after a drop.
StillOwes(w) ==
    /\ owes' = IF "says_once" \in Break THEN [owes EXCEPT ![w] = "none"] ELSE owes
    /\ does' = [does EXCEPT ![w] = "nothing"]

Tell(w) == owes[w] # "none" /\ Apply(w) /\ Told(w) /\ UNCHANGED <<saw, on, runs, made, verdicts, trouble>>
LostOnTheWay(w) ==
    /\ owes[w] # "none" /\ StillOwes(w) /\ trouble' = trouble + 1
    /\ UNCHANGED <<task, saw, on, runs, made, verdicts>>
AnswerLost(w) ==
    /\ owes[w] # "none" /\ Takes(w) /\ Apply(w) /\ StillOwes(w) /\ trouble' = trouble + 1
    /\ UNCHANGED <<saw, on, runs, made, verdicts>>

Killed(w) ==
    /\ does[w] # "nothing" /\ trouble' = trouble + 1 /\ does' = [does EXCEPT ![w] = "nothing"]
    /\ owes' = IF "forgets" \in Break THEN [owes EXCEPT ![w] = "none"] ELSE owes
    /\ runs' = IF "forgets_runs" \in Break THEN [runs EXCEPT ![w] = [c \in Commits |-> 0]] ELSE runs
    /\ UNCHANGED <<task, saw, on, made, verdicts>>

--------------------------------------------------------------------------
\* The lead sets the task aside at any moment, and brings it back.
Park ==
    /\ state \in {"open", "claimed", "done"} /\ state' = "parked" /\ commit' = 0 /\ rev' = rev + 1 /\ trouble' = trouble + 1
    /\ UNCHANGED <<by, does, saw, on, owes, runs, made, verdicts>>
Unpark ==
    /\ state = "parked" /\ state' = "open" /\ rev' = rev + 1
    /\ UNCHANGED <<commit, by, does, saw, on, owes, runs, made, verdicts, trouble>>

Bad == trouble < Trouble /\ (Claim(FALSE) \/ Park \/ \E w \in Workers : LostOnTheWay(w) \/ AnswerLost(w) \/ Killed(w))
BuilderMoves == Claim(TRUE) \/ Resume \/ StartBuild \/ Built \/ NotBuilt \/ GiveUp
VerifierMoves(v) == StartJudging(v) \/ Judge(v, TRUE) \/ Judge(v, FALSE)
Next == Bad \/ Unpark \/ BuilderMoves \/ (\E v \in Verifiers : VerifierMoves(v)) \/ \E w \in Workers : Tell(w)

Spec == Init /\ [][Next]_vars /\ WF_vars(BuilderMoves) /\ WF_vars(Unpark)
        /\ (\A v \in Verifiers : WF_vars(VerifierMoves(v))) /\ \A w \in Workers : WF_vars(Tell(w))
============================================================================
