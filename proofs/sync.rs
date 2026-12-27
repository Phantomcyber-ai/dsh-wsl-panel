// Verus proof: lib/kernel-manifest.js diff/digest + lib/index.js sync mode decision + GC.
// `diff` builds two Maps (rel -> (size, sha)); `cls` mirrors the exact branch logic of
// diff() for every rel. Modes: 0=skip, 1=delta, 2=full. The guard
// `changed / max(1,fileCount) < 0.4` is expressed exactly as `5 * changed < 2 * den`.

use vstd::prelude::*;

verus! {

/// Exact classification of a rel in diff(prev, next):
/// 0=added, 1=changed, 2=same, 3=removed, 4=absent from both.
spec fn cls(a: Map<nat, (nat, nat)>, b: Map<nat, (nat, nat)>, rel: nat) -> int {
    if !a.dom().contains(rel) {
        if b.dom().contains(rel) { 0 } else { 4 }
    } else if !b.dom().contains(rel) {
        3
    } else if a[rel] == b[rel] {
        2
    } else {
        1
    }
}

/// Theorem 1: every rel in the next manifest is added, changed, or same.
proof fn cls_of_b(a: Map<nat, (nat, nat)>, b: Map<nat, (nat, nat)>, rel: nat)
    requires b.dom().contains(rel),
    ensures cls(a, b, rel) == 0 || cls(a, b, rel) == 1 || cls(a, b, rel) == 2,
{
}

/// Theorem 2: every rel in the previous manifest is changed, same, or removed.
proof fn cls_of_a(a: Map<nat, (nat, nat)>, b: Map<nat, (nat, nat)>, rel: nat)
    requires a.dom().contains(rel),
    ensures cls(a, b, rel) == 1 || cls(a, b, rel) == 2 || cls(a, b, rel) == 3,
{
}

/// Theorem 3: added ⟺ only in b; removed ⟺ only in a.
proof fn cls_added_removed(a: Map<nat, (nat, nat)>, b: Map<nat, (nat, nat)>, rel: nat)
    ensures
        cls(a, b, rel) == 0 <==> (!a.dom().contains(rel) && b.dom().contains(rel)),
        cls(a, b, rel) == 3 <==> (a.dom().contains(rel) && !b.dom().contains(rel)),
{
}

/// Theorem 4: for a shared rel, changed ⟺ (size,sha) differs, same ⟺ equal.
proof fn cls_changed_same(a: Map<nat, (nat, nat)>, b: Map<nat, (nat, nat)>, rel: nat)
    requires a.dom().contains(rel), b.dom().contains(rel),
    ensures
        cls(a, b, rel) == 1 <==> a[rel] != b[rel],
        cls(a, b, rel) == 2 <==> a[rel] == b[rel],
{
}

/// Digest abstraction: additive per-entry hash, invariant under any permutation.
/// JS sorts `rel\0size\0sha\n` before hashing; this models the stronger property.
pub struct Entry { pub rel: nat, pub size: nat, pub sha: nat }

spec fn entry_hash(e: Entry) -> nat {
    e.rel * 100000000 + e.size * 10000 + e.sha
}

spec fn digest_sum(files: Seq<Entry>) -> nat
    decreases files.len(),
{
    if files.len() == 0 { 0 }
    else { entry_hash(files[0]) + digest_sum(files.subrange(1, files.len() as int)) }
}

proof fn digest_sum_append(s1: Seq<Entry>, s2: Seq<Entry>)
    ensures digest_sum(s1 + s2) == digest_sum(s1) + digest_sum(s2),
    decreases s1.len(),
{
    if s1.len() > 0 {
        assert((s1 + s2).subrange(1, (s1 + s2).len() as int)
            == s1.subrange(1, s1.len() as int) + s2);
        digest_sum_append(s1.subrange(1, s1.len() as int), s2);
    }
}

proof fn digest_single(e: Entry)
    ensures digest_sum(seq![e]) == entry_hash(e),
{
    assert(seq![e].len() == 1);
    assert(seq![e].subrange(1, 1) == Seq::empty());
    assert(digest_sum(Seq::empty()) == 0);
    assert(digest_sum(seq![e]) == entry_hash(e) + digest_sum(Seq::empty()));
}

proof fn digest_pair(a: Entry, b: Entry)
    ensures digest_sum(seq![a, b]) == entry_hash(a) + entry_hash(b),
{
    assert(seq![a, b] == seq![a] + seq![b]);
    digest_sum_append(seq![a], seq![b]);
    digest_single(a);
    digest_single(b);
}

/// Theorem 5: swapping two adjacent entries preserves digest (⇒ order-independent).
proof fn digest_swap_invariant(prefix: Seq<Entry>, a: Entry, b: Entry, suffix: Seq<Entry>)
    ensures
        digest_sum(prefix + seq![a, b] + suffix)
            == digest_sum(prefix + seq![b, a] + suffix),
{
    assert((prefix + seq![a, b]) + suffix == prefix + (seq![a, b] + suffix));
    assert((prefix + seq![b, a]) + suffix == prefix + (seq![b, a] + suffix));
    digest_sum_append(prefix, seq![a, b] + suffix);
    digest_sum_append(seq![a, b], suffix);
    digest_sum_append(prefix, seq![b, a] + suffix);
    digest_sum_append(seq![b, a], suffix);
    digest_pair(a, b);
    digest_pair(b, a);
    let p = digest_sum(prefix);
    let ha = entry_hash(a);
    let hb = entry_hash(b);
    let sf = digest_sum(suffix);
    assert(digest_sum(prefix + seq![a, b] + suffix) == p + ((ha + hb) + sf));
    assert(digest_sum(prefix + seq![b, a] + suffix) == p + ((hb + ha) + sf));
    assert(p + ((ha + hb) + sf) == p + ((hb + ha) + sf));
}

/// Sync mode decision, mirroring syncKernelLocked() lines 993-1030.
spec fn ratio_ok(changed: nat, file_count: nat) -> bool {
    let den = if file_count > 0 { file_count } else { 1 };
    5 * changed < 2 * den
}

spec fn mode_of(same_version: bool, deps_ok: bool, has_agent_man: bool,
                digest_eq: bool, changed: nat, file_count: nat) -> int {
    if same_version && deps_ok && has_agent_man && digest_eq { 0 }
    else if same_version && deps_ok && has_agent_man && changed > 0
        && ratio_ok(changed, file_count) { 1 }
    else { 2 }
}

/// Theorem 6: skip only when version, deps, agent manifest, and digest all agree.
proof fn skip_implies_all_checks(sv: bool, do_: bool, hm: bool, de: bool, ch: nat, fc: nat)
    requires mode_of(sv, do_, hm, de, ch, fc) == 0,
    ensures sv && do_ && hm && de,
{
}

/// Theorem 7: delta only when same version + deps OK + agent manifest + 0 < changed < 40%.
proof fn delta_implies_ratio(sv: bool, do_: bool, hm: bool, de: bool, ch: nat, fc: nat)
    requires mode_of(sv, do_, hm, de, ch, fc) == 1,
    ensures sv && do_ && hm && ch > 0 && ratio_ok(ch, fc),
{
}

/// Theorem 8: bad dependency check can never take skip or delta (must be full).
proof fn bad_deps_force_full(sv: bool, hm: bool, de: bool, ch: nat, fc: nat)
    ensures mode_of(sv, false, hm, de, ch, fc) == 2,
{
}

/// Theorem 9: version mismatch can never take skip or delta.
proof fn version_mismatch_forces_full(do_: bool, hm: bool, de: bool, ch: nat, fc: nat)
    ensures mode_of(false, do_, hm, de, ch, fc) == 2,
{
}

/// Theorem 10: the 40% guard is strict — exactly 40% never qualifies.
proof fn ratio_strict_boundary(k: nat)
    requires k > 0,
    ensures !ratio_ok(2 * k, 5 * k),
{
    assert(5 * (2 * k) >= 2 * (5 * k)) by (nonlinear_arith)
        requires k > 0;
}

/// Cleanup model: GC removes only directories whose version != current.
spec fn gc_removed(dirs: Seq<int>, current: int) -> Set<int>
    decreases dirs.len(),
{
    if dirs.len() == 0 { Set::empty() }
    else if dirs[0] == current { gc_removed(dirs.subrange(1, dirs.len() as int), current) }
    else { gc_removed(dirs.subrange(1, dirs.len() as int), current).insert(dirs[0]) }
}

/// Theorem 11: GC never removes the current version mirror.
proof fn gc_keeps_current(dirs: Seq<int>, current: int)
    ensures !gc_removed(dirs, current).contains(current),
    decreases dirs.len(),
{
    if dirs.len() > 0 {
        if dirs[0] == current {
            assert(gc_removed(dirs, current) == gc_removed(dirs.subrange(1, dirs.len() as int), current));
            gc_keeps_current(dirs.subrange(1, dirs.len() as int), current);
        } else {
            assert(dirs[0] != current);
            gc_keeps_current(dirs.subrange(1, dirs.len() as int), current);
        }
    }
}

/// Work files: (kind, version); kind 0=manifest, 1=delta.
pub struct WorkFile { pub kind: nat, pub version: int }

spec fn work_removed(files: Seq<WorkFile>, current: int) -> Set<(nat, int)>
    decreases files.len(),
{
    if files.len() == 0 { Set::empty() }
    else if files[0].version == current { work_removed(files.subrange(1, files.len() as int), current) }
    else { work_removed(files.subrange(1, files.len() as int), current).insert((files[0].kind, files[0].version)) }
}

/// Theorem 12: GC never removes current-version manifest/delta work files.
proof fn work_gc_keeps_current(files: Seq<WorkFile>, current: int)
    ensures
        !work_removed(files, current).contains((0, current)),
        !work_removed(files, current).contains((1, current)),
    decreases files.len(),
{
    if files.len() > 0 {
        if files[0].version == current {
            assert(work_removed(files, current) == work_removed(files.subrange(1, files.len() as int), current));
            work_gc_keeps_current(files.subrange(1, files.len() as int), current);
        } else {
            assert(files[0].version != current);
            work_gc_keeps_current(files.subrange(1, files.len() as int), current);
        }
    }
}

/// Cleanup is only reachable after digest verification.
spec fn cleanup_allowed(after_digest: nat, expected_digest: nat) -> bool {
    after_digest == expected_digest
}

/// Theorem 13: cleanup requires exact digest equality (else MANIFEST_MISMATCH).
proof fn cleanup_requires_digest_match(a: nat, e: nat)
    requires cleanup_allowed(a, e),
    ensures a == e,
{
}

} // verus!

fn main() {}
