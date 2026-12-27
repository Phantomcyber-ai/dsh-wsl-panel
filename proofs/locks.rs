// Verus proof: lib/locks.js — cross-process file lock semantics.
// `LockInfo` mirrors readLock(): pid > 0 means a usable pid, same_host mirrors
// `info.host === os.hostname()`, and `alive` abstracts `pidAlive(pid)`.
// `is_stale` mirrors the branch order in isStale(); `release_deletes` mirrors the
// token guard in release() followed by unlinkSync.

use vstd::prelude::*;

verus! {

pub struct LockInfo {
    pub pid: int,
    pub started_at: int,
    pub same_host: bool,
}

spec fn is_stale(info: Option<LockInfo>, now: int, ttl: int, alive: bool) -> bool {
    if info.is_none() {
        true // unreadable / corrupt lock file
    } else {
        let i = info.unwrap();
        let age = now - i.started_at;
        if !i.same_host {
            age > ttl // foreign-host: only stale after TTL
        } else if i.pid > 0 && !alive {
            true // dead-pid
        } else {
            age > ttl // ttl-expired
        }
    }
}

/// Theorem 1: unreadable lock is always stale (self-healing after crash mid-write).
proof fn stale_when_unreadable(now: int, ttl: int, alive: bool)
    ensures is_stale(None, now, ttl, alive),
{
}

/// Theorem 2: dead pid on the same host makes the lock immediately stale.
proof fn stale_when_dead_pid(pid: int, started_at: int, now: int, ttl: int)
    requires pid > 0,
    ensures is_stale(Some(LockInfo { pid, started_at, same_host: true }), now, ttl, false),
{
}

/// Theorem 3: TTL expiry always makes the lock stale (even if the pid still lives).
proof fn stale_when_ttl_expired(info: LockInfo, now: int, ttl: int, alive: bool)
    requires now - info.started_at > ttl,
    ensures is_stale(Some(info), now, ttl, alive),
{
}

/// Theorem 4: same-host, live pid, within TTL ⇒ not stale (live holder is never stolen).
proof fn fresh_when_alive_and_recent(info: LockInfo, now: int, ttl: int)
    requires info.same_host, info.pid > 0, now - info.started_at <= ttl,
    ensures !is_stale(Some(info), now, ttl, true),
{
}

/// Theorem 5: foreign-host lock is not stolen before TTL even if its pid looks dead.
proof fn foreign_host_protected_before_ttl(info: LockInfo, now: int, ttl: int, alive: bool)
    requires !info.same_host, now - info.started_at <= ttl,
    ensures !is_stale(Some(info), now, ttl, alive),
{
}

/// Theorem 6: staleness is monotone in wall-clock time (same info/host/alive).
proof fn stale_monotone_in_now(info: Option<LockInfo>, now1: int, now2: int, ttl: int, alive: bool)
    requires now1 <= now2,
    ensures is_stale(info, now1, ttl, alive) ==> is_stale(info, now2, ttl, alive),
{
    if info.is_some() && now2 - info.unwrap().started_at > ttl {
        // ttl-expired branch already covers now2
    }
}

/// Theorem 7: token guard — a mismatched token never deletes another holder's lock.
/// Mirrors `if (cur && handle.token && cur.token !== handle.token) return false`.
spec fn release_deletes(cur_exists: bool, cur_token: int, held_token: int) -> bool {
    cur_exists && (held_token == 0 || cur_token == held_token)
}

proof fn token_guard_blocks(cur_token: int, held_token: int)
    requires held_token > 0, cur_token != held_token,
    ensures !release_deletes(true, cur_token, held_token),
{
}

/// Theorem 8: matching token with an existing lock allows deletion.
proof fn token_guard_allows(cur_token: int, held_token: int)
    requires cur_token == held_token,
    ensures release_deletes(true, cur_token, held_token),
{
}

/// Theorem 9: no existing lock file ⇒ release cannot report success.
proof fn release_requires_existing_lock(cur_token: int, held_token: int)
    ensures !release_deletes(false, cur_token, held_token),
{
}

/// acquire() model: two `wx` attempts at most; mirrors the loop in acquire().
/// 0 = acquired, 1 = busy (live holder), 2 = contended (both attempts stale-raced).
spec fn acquire_outcome(first_wx: bool, first_stale: bool, second_wx: bool, second_stale: bool) -> int {
    if first_wx { 0 }
    else if !first_stale { 1 }
    else if second_wx { 0 }
    else if !second_stale { 1 }
    else { 2 }
}

/// Theorem 10: a live holder is never stolen.
proof fn live_holder_never_stolen(second_wx: bool, second_stale: bool)
    ensures acquire_outcome(false, false, second_wx, second_stale) == 1,
{
}

/// Theorem 11: takeover after stale detection requires winning the second `wx` race.
proof fn takeover_requires_second_wx(first_stale: bool, second_stale: bool)
    requires first_stale,
    ensures acquire_outcome(false, first_stale, false, second_stale) != 0,
{
}

/// Theorem 12: acquire has a bounded outcome domain (terminates in <= 2 attempts).
proof fn acquire_outcome_bounded(a: bool, b: bool, c: bool, d: bool)
    ensures
        0 <= acquire_outcome(a, b, c, d) <= 2,
{
}

} // verus!

fn main() {}
