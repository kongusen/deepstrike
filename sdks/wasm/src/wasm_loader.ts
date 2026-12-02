export interface WasmExports extends WebAssembly.Exports {
  memory: WebAssembly.Memory;
  ds_alloc(len: number): number;
  ds_dealloc(ptr: number, len: number): void;
  ds_result_ptr(): number;
  ds_result_len(): number;
  ds_error_ptr(): number;
  ds_error_len(): number;
  ds_kernel_start(cfgPtr: number, cfgLen: number, nowMs: number): number;
  ds_kernel_restore(snapPtr: number, snapLen: number): number;
  ds_kernel_step(handle: number, inPtr: number, inLen: number, nowMs: number): number;
  ds_kernel_snapshot(handle: number): number;
  ds_kernel_phase(handle: number): number;
  ds_kernel_turn(handle: number): number;
  ds_kernel_free(handle: number): void;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8");

export class WasmKernelRuntime {
  constructor(private readonly exports: WasmExports) {}

  readResult(): string {
    const ptr = this.exports.ds_result_ptr();
    const len = this.exports.ds_result_len();
    if (len === 0) return "";
    return decoder.decode(new Uint8Array(this.exports.memory.buffer, ptr, len));
  }

  readError(): string {
    const ptr = this.exports.ds_error_ptr();
    const len = this.exports.ds_error_len();
    if (len === 0) return "unknown WASM kernel error";
    return decoder.decode(new Uint8Array(this.exports.memory.buffer, ptr, len));
  }

  withString<T>(text: string, fn: (ptr: number, len: number) => T): T {
    const bytes = encoder.encode(text);
    const len = bytes.byteLength;
    const ptr = this.exports.ds_alloc(len);
    try {
      if (len > 0) {
        new Uint8Array(this.exports.memory.buffer, ptr, len).set(bytes);
      }
      return fn(ptr, len);
    } finally {
      this.exports.ds_dealloc(ptr, len);
    }
  }

  get raw(): WasmExports {
    return this.exports;
  }
}

export async function loadWasmRuntime(bytes: ArrayBuffer | Uint8Array): Promise<WasmKernelRuntime> {
  const buf = bytes instanceof Uint8Array ? new Uint8Array(bytes).buffer : bytes;
  const { instance } = await WebAssembly.instantiate(buf, {});
  return new WasmKernelRuntime(instance.exports as WasmExports);
}

export class WasmRunKernelHandle {
  private freed = false;

  private constructor(
    private readonly rt: WasmKernelRuntime,
    private readonly handle: number,
  ) {}

  static start(
    rt: WasmKernelRuntime,
    config: Record<string, unknown>,
    nowMs = Date.now(),
  ): { kernel: WasmRunKernelHandle; initialStep: Record<string, unknown> } {
    const handle = rt.withString(JSON.stringify(config), (p, l) =>
      rt.raw.ds_kernel_start(p, l, nowMs),
    );
    if (handle === 0) throw new Error(rt.readError());
    const initialStep = JSON.parse(rt.readResult()) as Record<string, unknown>;
    return { kernel: new WasmRunKernelHandle(rt, handle), initialStep };
  }

  static restore(rt: WasmKernelRuntime, snapshot: unknown): WasmRunKernelHandle {
    const handle = rt.withString(JSON.stringify(snapshot), (p, l) =>
      rt.raw.ds_kernel_restore(p, l),
    );
    if (handle === 0) throw new Error(rt.readError());
    return new WasmRunKernelHandle(rt, handle);
  }

  step(input: unknown, nowMs = Date.now()): Record<string, unknown> {
    if (this.freed) throw new Error("WasmRunKernelHandle already freed");
    const ok = this.rt.withString(JSON.stringify(input), (p, l) =>
      this.rt.raw.ds_kernel_step(this.handle, p, l, nowMs),
    );
    if (ok === 0) throw new Error(this.rt.readError());
    return JSON.parse(this.rt.readResult()) as Record<string, unknown>;
  }

  snapshot(): unknown {
    if (this.freed) throw new Error("WasmRunKernelHandle already freed");
    const ok = this.rt.raw.ds_kernel_snapshot(this.handle);
    if (ok === 0) throw new Error(this.rt.readError());
    return JSON.parse(this.rt.readResult());
  }

  phase(): string {
    if (this.freed) throw new Error("WasmRunKernelHandle already freed");
    const ok = this.rt.raw.ds_kernel_phase(this.handle);
    if (ok === 0) throw new Error(this.rt.readError());
    return this.rt.readResult();
  }

  turn(): number {
    if (this.freed) throw new Error("WasmRunKernelHandle already freed");
    return this.rt.raw.ds_kernel_turn(this.handle);
  }

  free(): void {
    if (!this.freed) {
      this.freed = true;
      this.rt.raw.ds_kernel_free(this.handle);
    }
  }
}
