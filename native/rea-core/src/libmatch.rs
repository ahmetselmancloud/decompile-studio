//! Tags functions belonging to third-party/runtime libraries. Nothing is ever removed.

use std::collections::HashMap;

pub struct Tag {
    pub rva: u32,
    pub lib: String,
    pub layer: &'static str,
    pub confidence: f32,
    pub candidates: Vec<String>,
}

pub struct Func<'a> {
    pub rva: u32,
    pub size: u32,
    pub name: &'a str,
}

pub struct Input<'a> {
    pub functions: &'a [Func<'a>],
    pub strings: &'a [(u32, &'a str)],
    pub string_refs: &'a [(u32, u32)],
    pub calls: &'a [(u32, u32)],
    pub hashes: &'a [(u32, String)],
    pub known: &'a HashMap<String, Vec<(String, String)>>,
}

const EXTS: &[&str] = &[
    ".c", ".cc", ".cpp", ".cxx", ".h", ".hpp", ".inl", ".inc", ".rs", ".s", ".asm",
];
const MARKERS: &[&str] = &[
    "third_party", "third-party", "thirdparty", "external", "deps", "vendor", "buildtrees",
];
const LIBS: &[&str] = &[
    "openssl", "boringssl", "zlib", "libpng", "libjpeg-turbo", "freetype", "harfbuzz", "icu",
    "sqlite", "protobuf", "abseil-cpp", "skia", "curl", "ffmpeg", "libuv", "boost", "lz4", "zstd",
    "brotli", "nghttp2", "grpc", "opus", "libvpx", "webrtc",
];
const BANNED: &[&str] = &["blink", "chromium", "chrome", "src", "base", "node_modules"];

fn valid(name: &str) -> bool {
    (2..=64).contains(&name.len())
        && name
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"_.+-".contains(&b))
        // rejects "." and ".."
        && name.bytes().any(|b| b.is_ascii_alphanumeric())
        && !BANNED.contains(&name)
}

fn digit_at_start(s: &str) -> bool {
    s.starts_with(|c: char| c.is_ascii_digit())
}

fn crate_name(dir: &str) -> Option<&str> {
    // requiring "N." keeps names such as "md-5" whole
    dir.match_indices('-')
        .find(|&(i, _)| {
            dir[i + 1..].split_once('.').is_some_and(|(major, _)| {
                !major.is_empty() && major.bytes().all(|b| b.is_ascii_digit())
            })
        })
        .map(|(i, _)| &dir[..i])
}

fn listed(comp: &str) -> Option<&str> {
    let base = match comp.rsplit_once('-') {
        Some((base, version)) if digit_at_start(version) => base,
        _ => comp,
    };
    match base {
        "qtbase" => Some("qt"),
        "sqlite3.c" => Some("sqlite"),
        _ if LIBS.contains(&base) => Some(base),
        _ => None,
    }
}

pub fn library_from_path(value: &str) -> Option<String> {
    if value.len() > 512 {
        return None;
    }
    let s = value.replace('\\', "/").to_ascii_lowercase();
    let end = s.match_indices('.').find_map(|(i, _)| {
        EXTS.iter().find_map(|ext| {
            let tail = s[i..].strip_prefix(ext)?;
            (tail.is_empty() || tail.starts_with(|c: char| c == ':' || c.is_whitespace()))
                .then_some(i + ext.len())
        })
    })?;
    let p: Vec<&str> = s[..end].split('/').filter(|c| !c.is_empty()).collect();

    let vendored = p
        .windows(3)
        .rev()
        .find(|w| MARKERS.contains(&w[0]) && valid(w[1]))
        .map(|w| w[1]);
    let conan = || {
        p.windows(3)
            .find(|w| w[0] == ".conan" && w[1] == "data")
            .map(|w| w[2])
    };
    let cargo = || {
        p.windows(5)
            .find(|w| w[..3] == [".cargo", "registry", "src"])
            .and_then(|w| crate_name(w[4]))
    };
    let runtime = || {
        let rust = p.windows(3).any(|w| w[0] == "rustc" && w[2] == "library")
            || p.windows(2)
                .any(|w| w[0] == "library" && matches!(w[1], "std" | "core" | "alloc"));
        if rust {
            return Some("rust-std");
        }
        p.windows(2)
            .any(|w| matches!((w[0], w[1]), ("vctools", "crt") | ("minkernel", "crts")))
            .then_some("msvc-crt")
    };
    vendored
        .or_else(conan)
        .or_else(cargo)
        .or_else(runtime)
        .or_else(|| p.iter().rev().find_map(|c| listed(c)))
        .filter(|n| valid(n))
        .map(str::to_owned)
}

const UNTAGGED: u32 = u32::MAX;
const AMBIGUOUS: u32 = 0;

#[derive(Default)]
struct Interner {
    names: Vec<String>,
    ids: HashMap<String, u32>,
}

impl Interner {
    fn id(&mut self, name: &str) -> u32 {
        if let Some(&id) = self.ids.get(name) {
            return id;
        }
        let id = self.names.len() as u32;
        self.names.push(name.to_owned());
        self.ids.insert(name.to_owned(), id);
        id
    }
}

fn index_of(functions: &[Func], rva: u32) -> Option<usize> {
    functions.binary_search_by_key(&rva, |f| f.rva).ok()
}

fn hash_counts<'a>(input: &'a Input) -> HashMap<&'a str, u32> {
    let mut counts = HashMap::with_capacity(input.hashes.len());
    for (rva, hash) in input.hashes {
        if index_of(input.functions, *rva).is_some() {
            *counts.entry(hash.as_str()).or_insert(0) += 1;
        }
    }
    counts
}

pub fn tag(input: &Input) -> Vec<Tag> {
    let funcs = input.functions;
    let n = funcs.len();
    let mut libs = Interner::default();
    libs.id("");
    let mut lib = vec![UNTAGGED; n];
    let mut layer = vec![""; n];

    // path
    let mut cache: HashMap<u32, Option<u32>> = HashMap::new();
    let mut hits: Vec<(u32, u32)> = Vec::new();
    for &(frva, srva) in input.string_refs {
        let Some(f) = index_of(funcs, frva) else { continue };
        let found = *cache.entry(srva).or_insert_with(|| {
            let i = input.strings.binary_search_by_key(&srva, |s| s.0).ok()?;
            library_from_path(input.strings[i].1).map(|name| libs.id(&name))
        });
        if let Some(l) = found {
            hits.push((f as u32, l));
        }
    }
    hits.sort_unstable();
    let mut rest = &hits[..];
    while let Some(&(f, _)) = rest.first() {
        let (mut best, mut top, mut second) = (0, 0, 0);
        while let Some(&(g, l)) = rest.first().filter(|h| h.0 == f) {
            let count = rest.iter().take_while(|&&h| h == (g, l)).count();
            rest = &rest[count..];
            if count > top {
                second = top;
                top = count;
                best = l;
            } else {
                second = second.max(count);
            }
        }
        if top >= 3 * second {
            lib[f as usize] = best;
            layer[f as usize] = "path";
        }
    }

    // hash
    let counts = hash_counts(input);
    let mut ambiguous: HashMap<usize, Vec<String>> = HashMap::new();
    for (rva, hash) in input.hashes {
        let Some(f) = index_of(funcs, *rva) else { continue };
        if lib[f] != UNTAGGED || funcs[f].size < 32 || counts[hash.as_str()] > 20 {
            continue;
        }
        let Some(known) = input.known.get(hash).filter(|k| !k.is_empty()) else {
            continue;
        };
        if known.iter().all(|c| c.0 == known[0].0) {
            lib[f] = libs.id(&known[0].0);
        } else {
            let mut names: Vec<String> = known.iter().map(|c| c.0.clone()).collect();
            names.sort_unstable();
            names.dedup();
            names.truncate(8);
            ambiguous.insert(f, names);
            lib[f] = AMBIGUOUS;
        }
        layer[f] = "hash";
    }

    // graph: only edges into candidates are kept
    let mut open: Vec<bool> = (0..n)
        .map(|f| lib[f] == UNTAGGED && funcs[f].name.starts_with("sub_"))
        .collect();
    let mut edges: Vec<(u32, u32)> = Vec::new();
    for &(from, to) in input.calls {
        if from == to {
            continue;
        }
        let Some(callee) = index_of(funcs, to).filter(|&c| open[c]) else {
            continue;
        };
        match index_of(funcs, from) {
            Some(caller) => edges.push((caller as u32, callee as u32)),
            // a caller we know nothing about cannot vouch for a library
            None => open[callee] = false,
        }
    }
    let mut start = vec![0u32; n + 1];
    for &(_, c) in &edges {
        start[c as usize] += 1;
    }
    for i in 1..=n {
        start[i] += start[i - 1];
    }
    let mut callers = vec![0u32; edges.len()];
    for &(from, to) in &edges {
        start[to as usize] -= 1;
        callers[start[to as usize] as usize] = from;
    }
    drop(edges);
    let of = |f: usize| &callers[start[f] as usize..start[f + 1] as usize];
    let mut pending: Vec<usize> = (0..n).filter(|&f| open[f] && !of(f).is_empty()).collect();
    for _ in 0..8 {
        let mut found = Vec::new();
        pending.retain(|&f| {
            let c = of(f);
            let l = lib[c[0] as usize];
            let agreed = l != UNTAGGED
                && l != AMBIGUOUS
                && c.iter().all(|&x| lib[x as usize] == l);
            if agreed {
                found.push((f, l));
            }
            !agreed
        });
        if found.is_empty() {
            break;
        }
        for (f, l) in found {
            lib[f] = l;
            layer[f] = "graph";
        }
    }

    (0..n)
        .filter(|&f| lib[f] != UNTAGGED)
        .map(|f| Tag {
            rva: funcs[f].rva,
            lib: libs.names[lib[f] as usize].clone(),
            layer: layer[f],
            confidence: match layer[f] {
                _ if lib[f] == AMBIGUOUS => 0.0,
                "path" => 0.95,
                "hash" => 0.9,
                _ => 0.6,
            },
            candidates: ambiguous.remove(&f).unwrap_or_default(),
        })
        .collect()
}

pub fn learnable<'a>(input: &'a Input, tags: &[Tag]) -> Vec<(&'a str, String, &'a str)> {
    let counts = hash_counts(input);
    input
        .hashes
        .iter()
        .filter(|(_, hash)| counts.get(hash.as_str()) == Some(&1))
        .filter_map(|(rva, hash)| {
            let f = &input.functions[index_of(input.functions, *rva)?];
            let t = &tags[tags.binary_search_by_key(rva, |t| t.rva).ok()?];
            (t.layer == "path" && f.size >= 32).then(|| (hash.as_str(), t.lib.clone(), f.name))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn func(rva: u32, size: u32) -> Func<'static> {
        Func { rva, size, name: "sub_x" }
    }

    #[test]
    fn paths() {
        let cases = [
            ("../../third_party/boringssl/src/crypto/x.cc", Some("boringssl")),
            (r"C:\b\third_party\angle\third_party\glslang\src\a.cpp:12", Some("glslang")),
            ("/h/.cargo/registry/src/index.crates.io-6f/md-5-0.10.5/src/lib.rs", Some("md-5")),
            ("/rustc/abc123/library/core/src/fmt/mod.rs", Some("rust-std")),
            ("https://x.com/third_party", None),
            (r"D:\app\src\main.cpp", None),
        ];
        for (path, want) in cases {
            assert_eq!(library_from_path(path).as_deref(), want, "{path}");
        }
    }

    #[test]
    fn layers_ambiguity_and_learning() {
        let functions = [func(1, 32), func(2, 31), func(3, 32), func(4, 32)];
        let hashes: Vec<(u32, String)> =
            [(1, "a"), (2, "b"), (3, "c"), (4, "d")].map(|(r, h)| (r, h.into())).into();
        let pair = |l: &str| (l.to_string(), "f".to_string());
        let known = HashMap::from([
            ("a".to_string(), vec![pair("curl")]),
            ("b".to_string(), vec![pair("curl")]),
            ("c".to_string(), vec![pair("zstd"), pair("lz4"), pair("zstd")]),
            ("d".to_string(), vec![pair("curl")]),
        ]);
        let input = Input {
            functions: &functions,
            strings: &[(100, "third_party/zlib/inflate.c")],
            string_refs: &[(1, 100)],
            calls: &[],
            hashes: &hashes,
            known: &known,
        };
        let tags = tag(&input);
        let got: Vec<_> = tags.iter().map(|t| (t.rva, t.lib.as_str(), t.layer)).collect();
        assert_eq!(got, [(1, "zlib", "path"), (3, "", "hash"), (4, "curl", "hash")]);
        assert_eq!(tags[1].candidates, ["lz4", "zstd"]);
        assert_eq!(tags[1].confidence, 0.0);
        assert_eq!(learnable(&input, &tags), [("a", "zlib".to_string(), "sub_x")]);
    }

    #[test]
    fn graph_spreads_until_an_outside_caller() {
        // 1 (zlib) -> 2 -> 3, and 5 -> 4 <- 1
        let functions = [func(1, 64), func(2, 8), func(3, 8), func(4, 8), func(5, 8)];
        let known = HashMap::new();
        let input = Input {
            functions: &functions,
            strings: &[(100, "third_party/zlib/inflate.c")],
            string_refs: &[(1, 100)],
            calls: &[(1, 2), (2, 3), (3, 3), (1, 4), (5, 4)],
            hashes: &[],
            known: &known,
        };
        let got: Vec<_> = tag(&input).iter().map(|t| (t.rva, t.layer)).collect();
        assert_eq!(got, [(1, "path"), (2, "graph"), (3, "graph")]);
    }

    #[test]
    fn precision_and_recall_on_mixed_app_and_libraries() {
        // 6 gerçek kütüphane fonksiyonu (zlib: 1,2,3; boringssl: 4,5; curl: 6) + 4 uygulama fonksiyonu (10..13)
        let functions = [
            func(1, 64), func(2, 48), func(3, 40),
            func(4, 64), func(5, 48), func(6, 64),
            func(10, 64), func(11, 48), func(12, 40), func(13, 40),
        ];
        let hashes: Vec<(u32, String)> = [(6, "curl_hash")].map(|(r, h)| (r, h.into())).into();
        let known = HashMap::from([("curl_hash".to_string(), vec![("curl".to_string(), "curl_easy_init".to_string())])]);
        let input = Input {
            functions: &functions,
            strings: &[
                (100, "third_party/zlib/inflate.c"),
                (101, "third_party/boringssl/src/crypto/evp.c"),
                (102, "D:/app/src/license.cpp"),
            ],
            string_refs: &[(1, 100), (4, 101), (10, 102)],
            calls: &[(1, 2), (2, 3), (4, 5), (10, 11), (11, 12), (10, 13), (1, 13)],
            hashes: &hashes,
            known: &known,
        };
        let truth: HashMap<u32, &str> = HashMap::from([
            (1, "zlib"), (2, "zlib"), (3, "zlib"), (4, "boringssl"), (5, "boringssl"), (6, "curl"),
        ]);
        let tags = tag(&input);
        let predicted: Vec<_> = tags.iter().filter(|t| !t.lib.is_empty()).collect();
        let tp = predicted.iter().filter(|t| truth.get(&t.rva) == Some(&t.lib.as_str())).count();
        let precision = tp as f64 / predicted.len().max(1) as f64;
        let recall = tp as f64 / truth.len() as f64;
        assert!(precision >= 0.99, "precision={precision} tp={tp} predicted={}", predicted.len());
        assert!(recall >= 0.99, "recall={recall} tp={tp} truth={}", truth.len());
    }
}
