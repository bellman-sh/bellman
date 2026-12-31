---------------------------- MODULE FactoryProps ----------------------------
EXTENDS Factory

TypeOK ==
    /\ state \in {"open", "claimed", "done", "verified", "parked"} /\ commit \in Commits /\ made \in Commits
    /\ (state = "done" => commit > 0) /\ trouble \in 0..Trouble

\* PROMISE: A task is verified only when its verifier judged the very commit it names, and passed it.
VerifiedIsJudged == state = "verified" => by \in Verifiers /\ commit \in judged[by]

\* PROMISE: A commit is sent back only by a verifier that judged that commit, and failed it.
SentBackForCause == [][state = "done" /\ state' = "claimed" => \E v \in Verifiers : commit \in failed[v]]_vars

\* PROMISE: A commit that passed its check is not built again because a message was lost or the worker was killed.
NotBuiltTwice == [][StartBuild => ~(on[B] > 0 /\ since = rev)]_vars

\* PROMISE: However often it's stopped and started, a builder makes no more runs on a task than it was given.
RunsAreCapped == made <= Runs

\* PROMISE: A task never sits forgotten: it ends up verified, or open with its runs used up, or waiting for a person after every verifier used its runs.
NothingForgotten == <>[](\/ state = "verified"
                         \/ state = "open" /\ runs[B][0] = Runs
                         \/ state = "done" /\ \A v \in Verifiers : runs[v][commit] = Runs)
=============================================================================
