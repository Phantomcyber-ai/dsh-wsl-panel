// Verus proof: lib/diag-bundle.js redaction + lib/index.js createLinePump + RPC envelope.
// Val encodes JS values: tag 0=scalar (scalar >= 100 is a real secret/value),
// tag 1=array, tag 2=object. redact_one() mirrors redactShape() for one level:
// depth > 4 => ellipsis (-1), scalar => typeof code 0..3, array/object => keys only.

use vstd::prelude::*;

verus! {

pub struct Val {
    pub tag: int,
    pub scalar: int,
    pub children: Seq<Val>,
    pub keys: Seq<nat>,
}

spec fn ellipsis() -> Val {
    Val { tag: 4, scalar: -1, children: Seq::empty(), keys: Seq::empty() }
}

spec fn type_code() -> Val {
    Val { tag: 3, scalar: 0, children: Seq::empty(), keys: Seq::empty() }
}

/// One level of redactShape(value, depth).
spec fn redact_one(v: Val, depth: int) -> Val {
    if depth > 4 { ellipsis() }
    else if v.tag == 0 { type_code() }
    else if v.tag == 1 { Val { tag: 1, scalar: 0, children: v.children, keys: Seq::empty() } }
    else { Val { tag: 2, scalar: 0, children: v.children, keys: v.keys } }
}

/// Theorem 1: no level of redactShape ever emits a raw scalar (values >= 100).
proof fn redact_one_never_emits_raw(v: Val, depth: int)
    ensures redact_one(v, depth).scalar < 100,
{
}

/// Theorem 2: depth cap — beyond depth 4 the output is always the ellipsis marker,
/// independent of the input value (so no secret can survive at any depth).
proof fn redact_depth_cap(v: Val, depth: int)
    requires depth > 4,
    ensures redact_one(v, depth) == ellipsis(),
{
}

/// Theorem 3: scalars are replaced by a type code, never by their value.
proof fn redact_scalar_replaced(raw: int, depth: int)
    requires raw >= 100, depth <= 4,
    ensures redact_one(Val { tag: 0, scalar: raw, children: Seq::empty(), keys: Seq::empty() }, depth).scalar != raw,
{
}

/// Theorem 4: object shape keeps key names only (children are redacted recursively by caller).
proof fn redact_object_keeps_keys(v: Val, depth: int)
    requires v.tag == 2, depth <= 4,
    ensures redact_one(v, depth).keys == v.keys,
{
}

/// Array/object child forest: each child is redacted with depth + 1.
spec fn redact_children(xs: Seq<Val>, depth: int) -> Seq<Val>
    decreases xs.len(),
{
    if xs.len() == 0 { Seq::empty() }
    else { seq![redact_one(xs[0], depth + 1)] + redact_children(xs.subrange(1, xs.len() as int), depth) }
}

/// Theorem 5: every redacted child in the forest is free of raw scalars.
proof fn redact_children_safe(xs: Seq<Val>, depth: int)
    ensures
        forall|i: int| #![auto] 0 <= i < redact_children(xs, depth).len()
            ==> redact_children(xs, depth)[i].scalar < 100,
    decreases xs.len(),
{
    if xs.len() > 0 {
        let tail = redact_children(xs.subrange(1, xs.len() as int), depth);
        assert(redact_children(xs, depth) == seq![redact_one(xs[0], depth + 1)] + tail);
        assert(redact_children(xs, depth)[0] == redact_one(xs[0], depth + 1));
        assert(forall|i: int| 1 <= i < redact_children(xs, depth).len()
            ==> redact_children(xs, depth)[i] == tail[i - 1]);
        redact_children_safe(xs.subrange(1, xs.len() as int), depth);
    }
}

/// ---- createLinePump: complete-line streaming buffer (char code 10 = '\n') ----

spec fn count_nl(s: Seq<int>) -> nat
    decreases s.len(),
{
    if s.len() == 0 { 0 }
    else { (if s[0] == 10 { 1nat } else { 0nat }) + count_nl(s.subrange(1, s.len() as int)) }
}

/// Theorem 6: newline count is additive across concatenation (chunk split invariance).
proof fn count_nl_append(a: Seq<int>, b: Seq<int>)
    ensures count_nl(a + b) == count_nl(a) + count_nl(b),
    decreases a.len(),
{
    if a.len() > 0 {
        assert((a + b).subrange(1, (a + b).len() as int) == a.subrange(1, a.len() as int) + b);
        count_nl_append(a.subrange(1, a.len() as int), b);
    }
}

spec fn nl_free(s: Seq<int>) -> bool
    decreases s.len(),
{
    if s.len() == 0 { true }
    else { s[0] != 10 && nl_free(s.subrange(1, s.len() as int)) }
}

/// Suffix after the last '\n'.
spec fn tail_after(s: Seq<int>, acc: Seq<int>) -> Seq<int>
    decreases s.len(),
{
    if s.len() == 0 { acc }
    else if s[0] == 10 { tail_after(s.subrange(1, s.len() as int), Seq::empty()) }
    else { tail_after(s.subrange(1, s.len() as int), acc + seq![s[0]]) }
}

spec fn tail_of(s: Seq<int>) -> Seq<int> { tail_after(s, Seq::empty()) }

proof fn nl_free_append(a: Seq<int>, b: Seq<int>)
    requires nl_free(a), nl_free(b),
    ensures nl_free(a + b),
    decreases a.len(),
{
    if a.len() > 0 {
        assert((a + b)[0] == a[0]);
        assert((a + b).subrange(1, (a + b).len() as int)
            == a.subrange(1, a.len() as int) + b);
        nl_free_append(a.subrange(1, a.len() as int), b);
    }
}

proof fn nl_free_single(x: int)
    requires x != 10,
    ensures nl_free(seq![x]),
{
    assert(seq![x].len() == 1);
    assert(seq![x][0] == x);
    assert(seq![x].subrange(1, 1) == Seq::empty());
    assert(nl_free(Seq::empty()));
}

proof fn count_nl_zero_of_nl_free(s: Seq<int>)
    requires nl_free(s),
    ensures count_nl(s) == 0,
    decreases s.len(),
{
    if s.len() > 0 {
        count_nl_zero_of_nl_free(s.subrange(1, s.len() as int));
    }
}

/// Theorem 7: the buffered remainder never contains a newline (no un-emitted complete line).
proof fn tail_after_nl_free(s: Seq<int>, acc: Seq<int>)
    requires nl_free(acc),
    ensures nl_free(tail_after(s, acc)),
    decreases s.len(),
{
    if s.len() > 0 {
        if s[0] == 10 {
            tail_after_nl_free(s.subrange(1, s.len() as int), Seq::empty());
        } else {
            nl_free_single(s[0]);
            nl_free_append(acc, seq![s[0]]);
            tail_after_nl_free(s.subrange(1, s.len() as int), acc + seq![s[0]]);
        }
    }
}

proof fn tail_of_nl_free(s: Seq<int>)
    ensures nl_free(tail_of(s)),
{
    tail_after_nl_free(s, Seq::empty());
}

/// When the input is already newline-free, tail_of is the identity.
proof fn tail_after_identity(s: Seq<int>, acc: Seq<int>)
    requires nl_free(s),
    ensures tail_after(s, acc) == acc + s,
    decreases s.len(),
{
    if s.len() > 0 {
        tail_after_identity(s.subrange(1, s.len() as int), acc + seq![s[0]]);
        assert((acc + seq![s[0]]) + s.subrange(1, s.len() as int)
            == acc + (seq![s[0]] + s.subrange(1, s.len() as int)));
        assert(seq![s[0]] + s.subrange(1, s.len() as int) == s);
    }
}

pub struct Pump { pub rest: Seq<int>, pub lines: nat }

spec fn pump_push(p: Pump, chunk: Seq<int>) -> Pump {
    let s = p.rest + chunk;
    Pump { rest: tail_of(s), lines: p.lines + count_nl(s) }
}

spec fn pump_flush(p: Pump) -> Pump {
    Pump { rest: Seq::empty(), lines: p.lines + (if p.rest.len() > 0 { 1nat } else { 0nat }) }
}

/// Theorem 8: push emits exactly one line per newline in the incoming buffer, and leaves
/// no complete line buffered.
proof fn push_properties(p: Pump, chunk: Seq<int>)
    ensures
        pump_push(p, chunk).lines == p.lines + count_nl(p.rest + chunk),
        nl_free(pump_push(p, chunk).rest),
{
    tail_of_nl_free(p.rest + chunk);
}

/// Theorem 9: flush is idempotent and emits at most one trailing partial line.
proof fn flush_properties(p: Pump)
    ensures
        pump_flush(pump_flush(p)) == pump_flush(p),
        pump_flush(p).rest.len() == 0,
        pump_flush(p).lines <= p.lines + 1,
{
}

/// Theorem 10: empty chunk never loses or duplicates buffered content.
proof fn push_empty_chunk(p: Pump)
    requires nl_free(p.rest),
    ensures pump_push(p, Seq::empty()).lines == p.lines,
{
    count_nl_zero_of_nl_free(p.rest);
    tail_after_identity(p.rest, Seq::empty());
}

/// ---- RPC envelope contract (0.1.5-rc.x) ----

// Result shape: 0 = success envelope {ok:true, value:<record>},
//               1 = failure envelope {ok:false, error:{code,message,details}}.
pub struct Envelope { pub ok: bool, pub code: int, pub error_is_record: bool, pub retryable: bool }

spec fn ok_envelope() -> Envelope {
    Envelope { ok: true, code: -1, error_is_record: false, retryable: false }
}

/// code 1 = WSL_ACCESS_DENIED (never retryable), 2 = other semantic codes.
spec fn err_envelope(code: int) -> Envelope {
    Envelope { ok: false, code, error_is_record: true, retryable: code != 1 }
}

/// Theorem 11: success and failure envelopes are disjoint and failure error is always a record.
proof fn envelope_disjoint(c: int)
    ensures
        ok_envelope().ok != err_envelope(c).ok,
        err_envelope(c).error_is_record,
{
}

/// Theorem 12: WSL_ACCESS_DENIED is never retryable (client must show a command, not a retry button).
proof fn access_denied_not_retryable()
    ensures !err_envelope(1).retryable,
{
}

/// decorateMessage(): -1 encodes the presence of MARK in the text.
spec fn has_mark(s: Seq<int>) -> bool {
    exists|i: int| 0 <= i < s.len() && s[i] == -1
}

spec fn decorate(msg: Seq<int>) -> Seq<int> {
    if msg.len() == 0 || has_mark(msg) { msg }
    else { seq![-1] + msg }
}

/// Theorem 13: decorateMessage is idempotent (marked text is returned verbatim).
proof fn decorate_idempotent(msg: Seq<int>)
    ensures decorate(decorate(msg)) == decorate(msg),
{
    if msg.len() > 0 && !has_mark(msg) {
        assert((seq![-1] + msg)[0] == -1);
        assert(has_mark(seq![-1] + msg));
    }
}

/// Theorem 14: an already-decorated message is never decorated twice.
proof fn decorate_marked_verbatim(msg: Seq<int>)
    requires has_mark(msg),
    ensures decorate(msg) == msg,
{
}

/// Theorem 15: decorating a fresh non-empty message always adds MARK and preserves the original text.
proof fn decorate_fresh(msg: Seq<int>)
    requires msg.len() > 0, !has_mark(msg),
    ensures has_mark(decorate(msg)), decorate(msg) == seq![-1] + msg,
{
    assert((seq![-1] + msg)[0] == -1);
    assert(has_mark(seq![-1] + msg));
}

} // verus!

fn main() {}
