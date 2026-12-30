// wslp-writer —— dsh-wsl-panel 内核同步写入端 MVP（v0.4 预研，2026-12-27）
//
// 设计依据：docs/rust-writer-research.md（parcopy NFS 配方同构：9p/virtiofs 下 12k~22k 小文件
// 的元数据往返是延迟瓶颈，串行 cp 打不满；并行让多个请求在飞）。
//
// 职责（只接管 bash 脚本的「整树拷入 + 校验」一段，native 补装/原子切换仍归 bash 前后段）：
//   读 manifest（kman 格式 files:[[rel,size,sha]…]）→ 并行 copy+hash 单趟（读 /mnt 一次，
//   边写 staging 边算 sha256，省掉旧流程的第二趟全树校验 IO）→ 逐文件比对 + 重算 digest
//   → NDJSON 事件流 stdout（宿主 runWslAsync onLine 逐行回调已就绪）。
//
// 用法：
//   wslp-writer --src <dir> --dst <dir> --manifest <json> [--workers N]
// 退出码：0=WRITER_OK（全匹配）1=WRITER_MISMATCH 2=WRITER_FAIL（IO/参数）
// 事件：start / progress（250ms 节流）/ verify / done / error；最后一行附 WRITER_OK|WRITER_MISMATCH|WRITER_FAIL

use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const CH: u64 = 1 << 20; // 1MiB 读缓冲

#[derive(Deserialize)]
struct Manifest {
    #[serde(rename = "fileCount")]
    file_count: u64,
    #[serde(rename = "totalBytes")]
    total_bytes: u64,
    digest: String,
    files: Vec<(String, u64, String)>, // [rel, size, sha256hex]
}

struct Args {
    src: PathBuf,
    dst: PathBuf,
    manifest: PathBuf,
    workers: usize,
    /// 可选：文件子集（delta 模式）——TSV 每行一个 rel，只处理这些文件
    /// （其余不动；per-file sha 对 manifest 校验，digest 重算跳过）。
    files: Option<PathBuf>,
}

fn parse_args() -> Result<Args, String> {
    let mut a = Args {
        src: PathBuf::new(),
        dst: PathBuf::new(),
        manifest: PathBuf::new(),
        workers: 16,
        files: None,
    };
    let mut it = std::env::args().skip(1);
    while let Some(k) = it.next() {
        match k.as_str() {
            "--src" => a.src = PathBuf::from(it.next().ok_or("--src 缺值")?),
            "--dst" => a.dst = PathBuf::from(it.next().ok_or("--dst 缺值")?),
            "--manifest" => a.manifest = PathBuf::from(it.next().ok_or("--manifest 缺值")?),
            "--files" => a.files = Some(PathBuf::from(it.next().ok_or("--files 缺值")?)),
            "--workers" => {
                a.workers = it
                    .next()
                    .ok_or("--workers 缺值")?
                    .parse()
                    .map_err(|_| "--workers 需要整数")?
            }
            other => return Err(format!("未知参数: {other}")),
        }
    }
    if a.src.as_os_str().is_empty() || a.dst.as_os_str().is_empty() || a.manifest.as_os_str().is_empty() {
        return Err("需要 --src --dst --manifest".into());
    }
    if a.workers == 0 || a.workers > 128 {
        return Err("--workers 取值 1~128".into());
    }
    Ok(a)
}

fn emit(v: serde_json::Value) {
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "{v}");
    let _ = out.flush();
}

fn emit_progress(done: u64, bytes: u64, failed: u64, total: u64, total_bytes: u64) {
    emit(serde_json::json!({
        "event": "progress", "done": done, "bytes": bytes,
        "total": total, "totalBytes": total_bytes, "failed": failed,
    }));
}

fn main() {
    let code = run();
    std::process::exit(code);
}

fn run() -> i32 {
    let args = match parse_args() {
        Ok(a) => a,
        Err(e) => {
            emit(serde_json::json!({"event": "error", "message": e}));
            eprintln!("WRITER_FAIL");
            return 2;
        }
    };
    let started = Instant::now();

    let raw = match fs::read_to_string(&args.manifest) {
        Ok(r) => r,
        Err(e) => {
            emit(serde_json::json!({"event": "error", "message": format!("读 manifest 失败: {e}")}));
            eprintln!("WRITER_FAIL");
            return 2;
        }
    };
    let manifest: Manifest = match serde_json::from_str(&raw) {
        Ok(m) => m,
        Err(e) => {
            emit(serde_json::json!({"event": "error", "message": format!("manifest 解析失败: {e}")}));
            eprintln!("WRITER_FAIL");
            return 2;
        }
    };
    if (manifest.files.len() as u64) != manifest.file_count {
        emit(serde_json::json!({"event": "error", "message": format!(
            "manifest files 长度 {} ≠ fileCount {}", manifest.files.len(), manifest.file_count)}));
        eprintln!("WRITER_FAIL");
        return 2;
    }
    // 合并语义（与 bash `cp -r "$SRC/." node_modules/` 对齐）：staging/node_modules 里已有
    // npm 装的 linux native 包，writer 只覆盖/新增 manifest 列出的文件，其余原样保留——
    // 故 dst 允许非空。逐文件原子覆盖，digest 校验只覆盖 manifest 文件集。

    // delta 子集模式（0.4.1）：--files TSV 每行一个 rel，只处理这些文件
    // （合并写入+逐文件 sha 校验；digest 重算跳过——未变文件由硬链接克隆保证与旧账本一致）
    let mut subset: Option<HashSet<usize>> = None;
    if let Some(tsv) = &args.files {
        let mut set = HashSet::new();
        let text = fs::read_to_string(tsv).map_err(|e| format!("读 --files 失败: {e}"));
        let text = match text {
            Ok(t) => t,
            Err(e) => {
                emit(serde_json::json!({"event": "error", "message": e}));
                eprintln!("WRITER_FAIL");
                return 2;
            }
        };
        let mut missing: Vec<String> = Vec::new();
        for (idx, line) in text.lines().enumerate() {
            let rel = line.trim();
            if rel.is_empty() {
                continue;
            }
            match manifest.files.iter().position(|(r, _, _)| r == rel) {
                Some(pos) => {
                    set.insert(pos);
                }
                None => missing.push(format!("#{}:{rel}", idx + 1)),
            }
        }
        if !missing.is_empty() {
            emit(serde_json::json!({"event": "error", "message": format!(
                "delta 表含 {} 个不在 manifest 的 rel（前 3: {}）", missing.len(), missing.iter().take(3).cloned().collect::<Vec<_>>().join(", "))}));
            eprintln!("WRITER_FAIL");
            return 2;
        }
        subset = Some(set);
    }
    let work: Vec<(usize, &(String, u64, String))> = manifest
        .files
        .iter()
        .enumerate()
        .filter(|(i, _)| subset.as_ref().map(|s| s.contains(i)).unwrap_or(true))
        .collect();
    let total = work.len() as u64;
    let total_bytes = work.iter().map(|(_, (_, sz, _))| *sz).sum();
    emit(serde_json::json!({
        "event": "start", "total": total, "totalBytes": total_bytes,
        "workers": args.workers, "src": args.src.display().to_string(),
        "dst": args.dst.display().to_string(),
        "mode": if subset.is_some() { "delta" } else { "full" },
    }));

    // 建目录树（rel 的全部父目录去重）
    let mut dirs: HashSet<PathBuf> = HashSet::new();
    for (_, (rel, _, _)) in &work {
        let p = args.dst.join(rel);
        if let Some(parent) = p.parent() {
            dirs.insert(parent.to_path_buf());
        }
    }
    for d in &dirs {
        if let Err(e) = fs::create_dir_all(d) {
            emit(serde_json::json!({"event": "error", "message": format!("建目录失败 {}: {e}", d.display())}));
            eprintln!("WRITER_FAIL");
            return 2;
        }
    }

    // 并行 copy+hash：文件清单按 worker 数切块，块内串行（顺序无关，块间天然并行）
    let done = Arc::new(AtomicU64::new(0));
    let bytes = Arc::new(AtomicU64::new(0));
    let failed = Arc::new(AtomicU64::new(0));
    let mismatch = Arc::new(AtomicU64::new(0));
    let bad_samples: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let observed_lines: Arc<Mutex<HashMap<usize, String>>> = Arc::new(Mutex::new(HashMap::with_capacity(manifest.files.len())));
    let finished = Arc::new(AtomicU64::new(0));

    let workers = args.workers.min(work.len().max(1)) as usize;
    std::thread::scope(|scope| {
        for w in 0..workers {
            let files: Vec<(usize, &(String, u64, String))> = work
                .iter()
                .skip(w)
                .step_by(workers)
                .copied()
                .collect();
            if files.is_empty() {
                continue;
            }
            let done = Arc::clone(&done);
            let bytes = Arc::clone(&bytes);
            let failed = Arc::clone(&failed);
            let mismatch = Arc::clone(&mismatch);
            let bad_samples = Arc::clone(&bad_samples);
            let observed_lines = Arc::clone(&observed_lines);
            let finished = Arc::clone(&finished);
            let src = args.src.clone();
            let dst = args.dst.clone();
            scope.spawn(move || {
                let mut buf = vec![0u8; CH as usize];
                for (i, (rel, size, want_sha)) in files {
                    let sp = src.join(rel);
                    let dp = dst.join(rel);
                    match copy_hash_verify(&sp, &dp, &mut buf) {
                        Ok(observed) => {
                            // 每文件完成即累加全局字节：原实现在 worker 末尾一次性 fetch_add，
                            // 导致 250ms 进度泵在拷贝期间始终读到 bytes=0，结束时突跳。
                            bytes.fetch_add(observed.0, Ordering::Relaxed);
                            if observed.1 != *want_sha || observed.0 != *size {
                                mismatch.fetch_add(1, Ordering::Relaxed);
                                let mut bs = bad_samples.lock().unwrap();
                                if bs.len() < 10 {
                                    bs.push(format!("{rel}: size {}/{} sha {}/{}", observed.0, size, &observed.1[..8.min(observed.1.len())], &want_sha[..8]));
                                }
                            }
                            observed_lines.lock().unwrap().insert(i, format!(
                                "{rel}\u{0}{}\u{0}{}\n", observed.0, observed.1));
                        }
                        Err(e) => {
                            failed.fetch_add(1, Ordering::Relaxed);
                            let mut bs = bad_samples.lock().unwrap();
                            if bs.len() < 10 {
                                bs.push(format!("{rel}: {e}"));
                            }
                        }
                    }
                    done.fetch_add(1, Ordering::Relaxed);
                    finished.fetch_add(1, Ordering::Relaxed);
                }
            });
        }
        // 进度泵：250ms 节流（NDJSON 走 stdout，宿主 runWslAsync onLine 逐行接）
        while finished.load(Ordering::Relaxed) < total {
            std::thread::sleep(Duration::from_millis(250));
            emit_progress(
                done.load(Ordering::Relaxed),
                bytes.load(Ordering::Relaxed),
                failed.load(Ordering::Relaxed),
                total,
                total_bytes,
            );
        }
        emit_progress(
            done.load(Ordering::Relaxed),
            bytes.load(Ordering::Relaxed),
            failed.load(Ordering::Relaxed),
            total,
            total_bytes,
        );
    });

    let elapsed = started.elapsed().as_millis() as u64;
    let failed_n = failed.load(Ordering::Relaxed);
    let mismatch_n = mismatch.load(Ordering::Relaxed);
    let bytes_n = bytes.load(Ordering::Relaxed);

    // digest 重算仅全量模式（delta 子集只覆盖部分文件，重算无意义——由逐文件 sha 校验兜底）
    let digest_ok = if subset.is_none() {
        // 与 kman.digestOf 同构：rel\0size\0sha\n 按 manifest 顺序——
        // 多 worker 完成顺序不定，必须按下标重组后再哈希
        let mut h = Sha256::new();
        {
            let obs = observed_lines.lock().unwrap();
            for i in 0..manifest.files.len() {
                if let Some(line) = obs.get(&i) {
                    h.update(line.as_bytes());
                }
            }
        }
        let observed_digest = format!("sha256:{}", hex(&h.finalize()));
        let ok = observed_digest == manifest.digest && failed_n == 0 && mismatch_n == 0;
        emit(serde_json::json!({
            "event": "verify", "digestOk": ok, "observedDigest": observed_digest,
            "expectedDigest": manifest.digest, "failed": failed_n, "mismatch": mismatch_n,
        }));
        ok
    } else {
        emit(serde_json::json!({
            "event": "verify", "digestOk": failed_n == 0 && mismatch_n == 0,
            "observedDigest": serde_json::Value::Null,
            "expectedDigest": manifest.digest, "failed": failed_n, "mismatch": mismatch_n,
            "mode": "delta",
        }));
        failed_n == 0 && mismatch_n == 0
    };
    if failed_n > 0 {
        let bs = bad_samples.lock().unwrap().join(" | ");
        emit(serde_json::json!({"event": "error", "message": format!("{} 个文件读取/写入失败: {bs}", failed_n)}));
    } else if mismatch_n > 0 {
        let bs = bad_samples.lock().unwrap().join(" | ");
        emit(serde_json::json!({"event": "error", "message": format!("{} 个文件 sha/size 与账本不符: {bs}", mismatch_n)}));
    }
    emit(serde_json::json!({
        "event": "done", "files": done.load(Ordering::Relaxed), "bytes": bytes_n,
        "elapsedMs": elapsed, "ok": digest_ok,
        "throughputMBps": if elapsed > 0 { Some((bytes_n / 1048576) as f64 / (elapsed as f64 / 1000.0)) } else { None },
    }));

    if digest_ok {
        println!("WRITER_OK files={} bytes={} elapsedMs={}", done.load(Ordering::Relaxed), bytes_n, elapsed);
        0
    } else if failed_n > 0 {
        eprintln!("WRITER_FAIL");
        2
    } else {
        eprintln!("WRITER_MISMATCH");
        1
    }
}

/// 单趟：读 src → 写 dst → 算 sha256；返回 (实际 size, observed sha)。
/// 硬链接安全：dst 若已存在（delta 的 cp -al 克隆树上）先 unlink 再建——
/// 直接 create 会截断共享 inode 写穿旧树（bash 同型事故）。
fn copy_hash_verify(
    src: &Path,
    dst: &Path,
    buf: &mut [u8],
) -> Result<(u64, String), String> {
    if dst.exists() {
        let _ = fs::remove_file(dst);
    }
    let mut fin = fs::File::open(src).map_err(|e| e.to_string())?;
    let mut fout = fs::File::create(dst).map_err(|e| e.to_string())?;
    let mut hasher = Sha256::new();
    let mut size: u64 = 0;
    loop {
        let n = fin.read(buf).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
        fout.write_all(&buf[..n]).map_err(|e| e.to_string())?;
        size += n as u64;
    }
    // 0644（node_modules 常规位；目录已 0755）——与 npm 落盘形态一致
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(dst, fs::Permissions::from_mode(0o644));
    }
    Ok((size, hex(&hasher.finalize())))
}

fn hex(b: &[u8]) -> String {
    let mut s = String::with_capacity(b.len() * 2);
    for byte in b {
        s.push_str(&format!("{byte:02x}"));
    }
    s
}
