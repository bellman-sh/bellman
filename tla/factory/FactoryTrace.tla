---------------------------- MODULE FactoryTrace ----------------------------
\* Replays what the workers and the room did against the model. The walks in
\* tests/factory-line.test.ts write one line for each thing that happened, with
\* how the task and the workers stood once every worker had stopped to wait. A
\* worker goes straight on after most of them, so its own next steps happen
\* before that line is compared.
EXTENDS FactoryProps, TraceData, Sequences, TLC

VARIABLES t, pos, same    \* which run, how far it has got, and whether it was seen to agree there

TraceInit == Init /\ t \in DOMAIN Traces /\ pos = 1 /\ same = FALSE

Now == Traces[t][pos]
Agrees ==
    /\ state = Now.state /\ rev = Now.rev /\ commit = Now.commit /\ made = Now.made /\ by = Now.by
    /\ \A w \in Workers : owes[w] = Now.owes[w] /\ (does[w] = "runs") = Now.runs[w]
Compare == ~same /\ Agrees /\ same' = TRUE /\ PrintT(<<"STEP", t, pos>>) /\ UNCHANGED <<vars, pos>>

Nothing == UNCHANGED vars
Logged ==
    /\ same /\ pos < Len(Traces[t]) /\ pos' = pos + 1 /\ same' = FALSE
    /\ LET e == Traces[t][pos + 1] IN
         CASE e.act \in {"Start", "ClaimLost"} -> Nothing
           [] e.act = "Claim"           -> Claim(TRUE) \/ (e.state # "claimed" /\ Nothing)
           [] e.act = "ClaimAnswerLost" -> Claim(FALSE) \/ (e.state # "claimed" /\ Nothing)
           [] e.act = "Built"           -> Built
           [] e.act = "NotBuilt"        -> NotBuilt
           [] e.act = "JudgePass"       -> Judge(e.who, TRUE)
           [] e.act = "JudgeFail"       -> Judge(e.who, FALSE)
           [] e.act = "Tell"            -> Tell(e.who)
           [] e.act = "TellLost"        -> LostOnTheWay(e.who)
           [] e.act = "TellAnswerLost"  -> AnswerLost(e.who) \/ (~Takes(e.who) /\ LostOnTheWay(e.who))
           \* Killed as it waited to claim a task or to say something again, it had nothing to lose.
           [] e.act = "Killed"          -> Killed(e.who) \/ (does[e.who] = "nothing" /\ Nothing)
           [] e.act = "Park"            -> Park
           [] e.act = "Unpark"          -> Unpark

Unlogged ==
    /\ ~same /\ UNCHANGED <<pos, same>>
    /\ Resume \/ StartBuild \/ GiveUp \/ \E v \in Verifiers : StartJudging(v)

TraceNext == (Compare \/ Logged \/ Unlogged) /\ UNCHANGED t
TraceSpec == TraceInit /\ [][TraceNext]_<<vars, t, pos, same>>
=============================================================================
