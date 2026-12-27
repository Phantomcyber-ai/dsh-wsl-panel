// Verus proof: lib/state.js — PanelState explicit state machine.
// Stages are encoded as integers: idle=0, preflight=1, syncing=2, starting=3,
// ready=4, stopping=5, failed=6. `allowed` mirrors ALLOWED exactly, and
// `ok_transition` mirrors `from === stage || (ALLOWED[from] || []).includes(stage)`.
// `bounded_push` mirrors push + splice(0, len - max) with max > 0.

use vstd::prelude::*;

verus! {

spec fn allowed(from: nat, to: nat) -> bool {
    if from == 0 { true }
    else if from == 1 { to == 2 || to == 3 || to == 6 || to == 0 || to == 5 }
    else if from == 2 { to == 2 || to == 3 || to == 6 || to == 0 || to == 5 }
    else if from == 3 { to == 4 || to == 6 || to == 0 || to == 5 }
    else if from == 4 { to == 5 || to == 3 || to == 2 || to == 6 }
    else if from == 5 { to == 0 || to == 6 || to == 3 }
    else if from == 6 { to == 1 || to == 2 || to == 3 || to == 0 || to == 5 }
    else { false }
}

spec fn ok_transition(from: nat, to: nat) -> bool {
    from == to || allowed(from, to)
}

spec fn bounded_push(len: nat, max: nat) -> nat {
    if max == 0 { 0 } else if len >= max { max } else { len + 1 }
}

/// Theorem 1: self-transitions are always legal (the JS `from === stage` short circuit).
proof fn self_transition_ok(s: nat)
    ensures ok_transition(s, s),
{
}

/// Theorem 2: idle accepts every valid stage.
proof fn idle_accepts_all(to: nat)
    requires to <= 6,
    ensures ok_transition(0, to),
{
}

/// Theorem 3: entering `failed` is always legal from any valid stage,
/// so `fail()` never appends an `invalid` record.
proof fn fail_never_invalid(from: nat)
    requires from <= 6,
    ensures ok_transition(from, 6),
{
}

/// Theorem 4: `ready` is only reachable from `starting` (normal boot), `idle`, or itself.
proof fn ready_only_from_starting_or_idle(from: nat)
    requires from <= 6, ok_transition(from, 4),
    ensures from == 3 || from == 0 || from == 4,
{
}

/// Theorem 5: `failed` cannot jump straight to `ready` — recovery must go through preflight/syncing/starting.
proof fn failed_cannot_enter_ready()
    ensures !ok_transition(6, 4),
{
}

/// Theorem 6: bounded history invariant under any finite sequence of transitions.
/// `oks[i]` is whether step i was legal; initial history length is 1 (init record).
spec fn history_len_after(oks: Seq<bool>, cur: nat, max: nat) -> nat
    decreases oks.len(),
{
    if oks.len() == 0 { cur }
    else { history_len_after(oks.subrange(1, oks.len() as int), bounded_push(cur, max), max) }
}

proof fn history_len_bounded_from(oks: Seq<bool>, cur: nat, max: nat)
    requires max >= 1, cur <= max,
    ensures history_len_after(oks, cur, max) <= max,
    decreases oks.len(),
{
    if oks.len() > 0 {
        assert(bounded_push(cur, max) <= max);
        history_len_bounded_from(oks.subrange(1, oks.len() as int), bounded_push(cur, max), max);
    }
}

proof fn history_len_bounded(oks: Seq<bool>, max: nat)
    requires max >= 1,
    ensures history_len_after(oks, 1, max) <= max,
{
    history_len_bounded_from(oks, 1, max);
}

/// Theorem 7: bounded invalid list invariant (JS caps at 10 via shift).
spec fn invalid_len_after(oks: Seq<bool>, cur: nat) -> nat
    decreases oks.len(),
{
    if oks.len() == 0 { cur }
    else {
        let next: nat = if oks[0] { cur } else if cur >= 10 { 10 } else { cur + 1 };
        invalid_len_after(oks.subrange(1, oks.len() as int), next)
    }
}

proof fn invalid_len_bounded_from(oks: Seq<bool>, cur: nat)
    requires cur <= 10,
    ensures invalid_len_after(oks, cur) <= 10,
    decreases oks.len(),
{
    if oks.len() > 0 {
        let next: nat = if oks[0] { cur } else if cur >= 10 { 10 } else { cur + 1 };
        assert(next <= 10);
        invalid_len_bounded_from(oks.subrange(1, oks.len() as int), next);
    }
}

proof fn invalid_len_bounded(oks: Seq<bool>)
    ensures invalid_len_after(oks, 0) <= 10,
{
    invalid_len_bounded_from(oks, 0);
}

/// Theorem 8: timing state (durations/enteredAt) is unchanged on self-transitions.
/// Mirrors `if (from !== stage) { durations[from] = at - enteredAt; ... }`.
spec fn step_entered_at(from: nat, to: nat, at: nat, prev: nat) -> nat {
    if from == to { prev } else { at }
}

proof fn self_transition_preserves_entered_at(s: nat, at: nat, prev: nat)
    ensures step_entered_at(s, s, at, prev) == prev,
{
}

proof fn change_transition_updates_entered_at(from: nat, to: nat, at: nat, prev: nat)
    requires from != to,
    ensures step_entered_at(from, to, at, prev) == at,
{
}

} // verus!

fn main() {}
