use std::cell::RefCell;
use std::collections::HashMap;
use std::slice;

use ds_kernel::{KernelInput, KernelSnapshot, RunConfig, RunKernel, RunPhase};

// Compile just the deterministic projector, without native host dependencies
// (storage, OS randomness and the default tokenizer) in either WASM build.
#[path = "../../ds-runtime/src/goals.rs"]
mod goals;

#[unsafe(no_mangle)]
pub extern "C" fn ds_replay_goal(ptr: *const u8, len: usize) -> u32 {
    let result = unsafe { read_utf8(ptr, len) }
        .and_then(|json| goals::replay_goal_json(&json).map_err(String::from));
    json_result(result)
}

#[unsafe(no_mangle)]
pub extern "C" fn ds_advance_goal(ptr: *const u8, len: usize) -> u32 {
    let result = unsafe { read_utf8(ptr, len) }.and_then(|json| {
        let (log, state) = serde_json::from_str(&json).map_err(|_| "invalid_input")?;
        let projection = goals::advance_goal(&log, state)?;
        serde_json::to_string(&projection).map_err(|_| "serialization_failed".to_owned())
    });
    json_result(result)
}

#[unsafe(no_mangle)]
pub extern "C" fn ds_plan_tools(ptr: *const u8, len: usize) -> u32 {
    let result = unsafe { read_utf8(ptr, len) }
        .and_then(|json| ds_kernel::tool_gate::plan_json(&json).map_err(|e| e.to_string()));
    json_result(result)
}

fn json_result(result: Result<String, String>) -> u32 {
    STATE.with(|s| {
        let mut state = s.borrow_mut();
        match result {
            Ok(json) => {
                state.set_result(json.into_bytes());
                1
            }
            Err(error) => state.set_error(error),
        }
    })
}

struct WasmState {
    next_id: u32,
    kernels: HashMap<u32, RunKernel>,
    last_result: Vec<u8>,
    last_error: Vec<u8>,
}

impl WasmState {
    fn new() -> Self {
        Self {
            next_id: 1,
            kernels: HashMap::new(),
            last_result: Vec::new(),
            last_error: Vec::new(),
        }
    }

    fn set_result(&mut self, bytes: Vec<u8>) {
        self.last_error.clear();
        self.last_result = bytes;
    }

    fn set_error(&mut self, msg: impl Into<String>) -> u32 {
        self.last_result.clear();
        self.last_error = msg.into().into_bytes();
        0
    }
}

thread_local! {
    static STATE: RefCell<WasmState> = RefCell::new(WasmState::new());
}

unsafe fn read_utf8(ptr: *const u8, len: usize) -> Result<String, String> {
    if len == 0 {
        return Ok(String::new());
    }
    if ptr.is_null() {
        return Err("null buffer pointer".to_string());
    }
    let slice = unsafe { slice::from_raw_parts(ptr, len) };
    std::str::from_utf8(slice)
        .map(ToOwned::to_owned)
        .map_err(|e| format!("invalid UTF-8: {e}"))
}

#[unsafe(no_mangle)]
pub extern "C" fn ds_alloc(len: usize) -> *mut u8 {
    let mut buf = Vec::<u8>::with_capacity(len.max(1));
    let ptr = buf.as_mut_ptr();
    std::mem::forget(buf);
    ptr
}

#[unsafe(no_mangle)]
pub extern "C" fn ds_dealloc(ptr: *mut u8, len: usize) {
    if !ptr.is_null() {
        unsafe {
            drop(Vec::from_raw_parts(ptr, 0, len.max(1)));
        }
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn ds_result_ptr() -> *const u8 {
    STATE.with(|s| s.borrow().last_result.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn ds_result_len() -> usize {
    STATE.with(|s| s.borrow().last_result.len())
}

#[unsafe(no_mangle)]
pub extern "C" fn ds_error_ptr() -> *const u8 {
    STATE.with(|s| s.borrow().last_error.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn ds_error_len() -> usize {
    STATE.with(|s| s.borrow().last_error.len())
}

#[unsafe(no_mangle)]
pub extern "C" fn ds_kernel_start(cfg_ptr: *const u8, cfg_len: usize, now_ms: f64) -> u32 {
    let json_str = match unsafe { read_utf8(cfg_ptr, cfg_len) } {
        Ok(s) => s,
        Err(e) => return STATE.with(|s| s.borrow_mut().set_error(e)),
    };
    let cfg: RunConfig = match serde_json::from_str(&json_str) {
        Ok(c) => c,
        Err(e) => {
            return STATE.with(|s| s.borrow_mut().set_error(format!("invalid RunConfig: {e}")));
        }
    };
    let (kernel, step) = match RunKernel::start(cfg, now_ms.max(0.0) as u64) {
        Ok(pair) => pair,
        Err(e) => return STATE.with(|s| s.borrow_mut().set_error(e.to_string())),
    };
    let step_bytes = match serde_json::to_vec(&step) {
        Ok(b) => b,
        Err(e) => return STATE.with(|s| s.borrow_mut().set_error(e.to_string())),
    };
    STATE.with(|s| {
        let mut st = s.borrow_mut();
        let id = st.next_id;
        st.next_id = st.next_id.wrapping_add(1).max(1);
        st.kernels.insert(id, kernel);
        st.set_result(step_bytes);
        id
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn ds_kernel_restore(snap_ptr: *const u8, snap_len: usize) -> u32 {
    let json_str = match unsafe { read_utf8(snap_ptr, snap_len) } {
        Ok(s) => s,
        Err(e) => return STATE.with(|s| s.borrow_mut().set_error(e)),
    };
    let snap: KernelSnapshot = match serde_json::from_str(&json_str) {
        Ok(c) => c,
        Err(e) => {
            return STATE.with(|s| {
                s.borrow_mut()
                    .set_error(format!("invalid KernelSnapshot: {e}"))
            });
        }
    };
    let kernel = match RunKernel::restore(snap) {
        Ok(k) => k,
        Err(e) => return STATE.with(|s| s.borrow_mut().set_error(e.to_string())),
    };
    STATE.with(|s| {
        let mut st = s.borrow_mut();
        let id = st.next_id;
        st.next_id = st.next_id.wrapping_add(1).max(1);
        st.kernels.insert(id, kernel);
        st.set_result(Vec::new());
        id
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn ds_kernel_step(
    handle: u32,
    in_ptr: *const u8,
    in_len: usize,
    now_ms: f64,
) -> u32 {
    let json_str = match unsafe { read_utf8(in_ptr, in_len) } {
        Ok(s) => s,
        Err(e) => return STATE.with(|s| s.borrow_mut().set_error(e)),
    };
    let input: KernelInput = match serde_json::from_str(&json_str) {
        Ok(i) => i,
        Err(e) => {
            return STATE.with(|s| {
                s.borrow_mut()
                    .set_error(format!("invalid KernelInput: {e}"))
            });
        }
    };
    STATE.with(|s| {
        let mut st = s.borrow_mut();
        let step_res = match st.kernels.get_mut(&handle) {
            Some(k) => k.step(input, now_ms.max(0.0) as u64),
            None => return st.set_error(format!("unknown kernel handle {handle}")),
        };
        let step = match step_res {
            Ok(out) => out,
            Err(e) => return st.set_error(e.to_string()),
        };
        match serde_json::to_vec(&step) {
            Ok(bytes) => {
                st.set_result(bytes);
                1
            }
            Err(e) => st.set_error(e.to_string()),
        }
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn ds_kernel_snapshot(handle: u32) -> u32 {
    STATE.with(|s| {
        let mut st = s.borrow_mut();
        let snap = match st.kernels.get(&handle) {
            Some(k) => k.snapshot(),
            None => return st.set_error(format!("unknown kernel handle {handle}")),
        };
        match serde_json::to_vec(&snap) {
            Ok(bytes) => {
                st.set_result(bytes);
                1
            }
            Err(e) => st.set_error(e.to_string()),
        }
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn ds_kernel_phase(handle: u32) -> u32 {
    STATE.with(|s| {
        let mut st = s.borrow_mut();
        let phase_str = match st.kernels.get(&handle).map(|k| k.phase()) {
            Some(RunPhase::Running) => "running",
            Some(RunPhase::AwaitingHost) => "awaiting_host",
            Some(RunPhase::Suspended) => "suspended",
            Some(RunPhase::Terminal) => "terminal",
            None => return st.set_error(format!("unknown kernel handle {handle}")),
        };
        st.set_result(phase_str.as_bytes().to_vec());
        1
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn ds_kernel_turn(handle: u32) -> u32 {
    STATE.with(|s| {
        s.borrow()
            .kernels
            .get(&handle)
            .map(|k| k.turn())
            .unwrap_or(0)
    })
}

/// An unknown handle counts as tainted.
#[unsafe(no_mangle)]
pub extern "C" fn ds_kernel_tainted(handle: u32) -> u32 {
    STATE.with(|s| {
        s.borrow()
            .kernels
            .get(&handle)
            .is_none_or(|k| k.tainted())
            .into()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn ds_kernel_mark_tainted(handle: u32) {
    STATE.with(|s| {
        if let Some(k) = s.borrow().kernels.get(&handle) {
            k.mark_tainted();
        }
    });
}

#[unsafe(no_mangle)]
pub extern "C" fn ds_kernel_free(handle: u32) {
    STATE.with(|s| {
        s.borrow_mut().kernels.remove(&handle);
    });
}
