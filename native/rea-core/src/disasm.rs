//! `disasm`: instruction list and basic blocks of one function.
use crate::inspect::hex;
use crate::pe::*;
use iced_x86::{Decoder, DecoderOptions, FlowControl, Formatter, Instruction, IntelFormatter, OpKind};
use serde_json::{json, Value};
use std::collections::BTreeSet;

const DEFAULT_SIZE: u32 = 4096;
const MAX_SIZE: u32 = 1 << 20;

pub fn run(path: &str, rva: u32, size: Option<u32>) -> Result<Value, String> {
    let file = std::fs::File::open(path).map_err(|e| format!("read failed: {e}"))?;
    let map = unsafe { memmap2::Mmap::map(&file) }.map_err(|e| format!("map failed: {e}"))?;
    let pe = Pe::parse(&map)?;
    disassemble(&pe, rva, size)
}

fn disassemble(pe: &Pe, rva: u32, size: Option<u32>) -> Result<Value, String> {
    let bits = match pe.machine {
        AMD64 => 64,
        0x14C => 32,
        m => return Err(format!("disasm bu mimaride desteklenmiyor: {m:#x}")),
    };
    // Reading the whole .pdata costs ~100 ms on a 365 MB module; a caller that knows the size skips it.
    let known = if size.is_some() { None } else { read_pdata(pe).functions.into_iter().find(|f| rva >= f.begin && rva < f.end) };
    // Without an explicit size an address inside a function selects the whole function.
    let (begin, len) = match (size, &known) {
        (Some(n), _) => (rva, n),
        (None, Some(f)) => (f.begin, f.end - f.begin),
        (None, None) => (rva, DEFAULT_SIZE),
    };
    let guessed = size.is_none() && known.is_none();
    let code = pe.bytes(begin, len.min(MAX_SIZE) as usize);
    if code.is_empty() {
        return Err(format!("{} adresinde dosyada kod yok", hex(begin)));
    }
    let mut decoder = Decoder::with_ip(bits, code, begin as u64, DecoderOptions::NONE);
    let mut list: Vec<Instruction> = Vec::new();
    let mut furthest = begin;
    while decoder.can_decode() {
        let ins = decoder.decode();
        list.push(ins);
        if let Some(t) = branch_target(&ins) {
            furthest = furthest.max(t);
        }
        // Unknown extent: stop at the first terminator no earlier branch jumps past.
        let ends = matches!(ins.flow_control(), FlowControl::Return | FlowControl::UnconditionalBranch | FlowControl::IndirectBranch | FlowControl::Exception);
        if guessed && ends && ins.next_ip() as u32 > furthest {
            break;
        }
    }
    let end = list.last().map_or(begin, |i| i.next_ip() as u32);
    let mut formatter = IntelFormatter::new();
    let instructions: Vec<Value> = list
        .iter()
        .map(|i| {
            let (mut mnemonic, mut operands) = (String::new(), String::new());
            formatter.format_mnemonic(i, &mut mnemonic);
            formatter.format_all_operands(i, &mut operands);
            let at = (i.ip() as u32 - begin) as usize;
            let bytes: String = code[at..at + i.len()].iter().map(|b| format!("{b:02x}")).collect();
            json!({
                "rva": hex(i.ip() as u32), "bytes_hex": bytes, "mnemonic": mnemonic, "operands": operands,
                "branch_target": branch_target(i).map(hex), "call_target": call_target(i).map(hex),
            })
        })
        .collect();
    Ok(json!({
        "ok": true, "rva": hex(begin), "end_rva": hex(end), "size": end - begin, "truncated": len > code.len() as u32,
        "instructions": instructions, "blocks": blocks(&list, begin, end),
    }))
}

fn near_target(i: &Instruction) -> Option<u32> {
    let near = matches!(i.op0_kind(), OpKind::NearBranch16 | OpKind::NearBranch32 | OpKind::NearBranch64);
    near.then(|| u32::try_from(i.near_branch_target()).ok()).flatten()
}
fn call_target(i: &Instruction) -> Option<u32> {
    if i.flow_control() == FlowControl::Call { near_target(i) } else { None }
}
fn branch_target(i: &Instruction) -> Option<u32> {
    if i.flow_control() == FlowControl::Call { None } else { near_target(i) }
}

fn blocks(list: &[Instruction], begin: u32, end: u32) -> Vec<Value> {
    let ends_block = |i: &Instruction| !matches!(i.flow_control(), FlowControl::Next | FlowControl::Call | FlowControl::IndirectCall | FlowControl::Interrupt);
    let starts: BTreeSet<u32> = list.iter().map(|i| i.ip() as u32).collect();
    let mut leaders = BTreeSet::from([begin]);
    for i in list.iter().filter(|i| ends_block(i)) {
        leaders.extend(branch_target(i).filter(|t| starts.contains(t)));
        leaders.insert(i.next_ip() as u32);
    }
    leaders.remove(&end);
    let bounds: Vec<u32> = leaders.iter().copied().chain([end]).collect();
    bounds
        .windows(2)
        .filter_map(|w| {
            let last = list[..list.partition_point(|i| (i.ip() as u32) < w[1])].last()?;
            let mut next: Vec<String> = branch_target(last).map(hex).into_iter().collect();
            let falls = !matches!(last.flow_control(), FlowControl::UnconditionalBranch | FlowControl::IndirectBranch | FlowControl::Return | FlowControl::Exception);
            if falls && w[1] < end {
                next.push(hex(w[1]));
            }
            Some(json!({ "start_rva": hex(w[0]), "end_rva": hex(w[1]), "successors": next }))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pe::tests::image;

    #[test]
    fn builds_instructions_and_cfg() {
        // test eax,eax; je +5; call 0x1020; ret; nop
        let mut body = vec![0x85, 0xC0, 0x74, 0x05, 0xE8, 0x17, 0, 0, 0, 0xC3];
        body.resize(0x40, 0x90);
        let img = image(AMD64, &[], &body);
        let r = disassemble(&Pe::parse(&img).unwrap(), 0x1000, None).unwrap();
        assert_eq!(r["size"], 10);
        assert_eq!(r["instructions"][1]["branch_target"], "0x1009");
        assert_eq!(r["instructions"][2]["call_target"], "0x1020");
        assert_eq!(r["instructions"][2]["bytes_hex"], "e817000000");
        assert_eq!(r["blocks"][0]["successors"], json!(["0x1009", "0x1004"]));
        assert_eq!(r["blocks"][1]["successors"], json!(["0x1009"]));
        assert_eq!(r["blocks"][2]["successors"], json!([]));
    }
}
