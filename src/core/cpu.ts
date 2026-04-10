export class XtensaCPU {
  // Physical Register File (64 registers for windowing)
  public pc: number = 0;
  private physRegs: Uint32Array = new Uint32Array(64); // Physical Register File (Standard LX7)
  public windowBase: number = 0;   // WB (0-15)
  public windowStart: number = 1;  // WS (bitmask)
  public sar: number = 0;          // Shift Amount Register
  public ps: number = 0;           // Processor State
  
  public lbeg = 0;
  public lend = 0;
  public lcount = 0;
  
  // Sparse Memory Regions
  private sram = new Uint8Array(4 * 1024 * 1024); // 4MB SRAM
  private rom = new Uint8Array(512 * 1024); // 512KB Internal ROM
  private flash = new Uint8Array(16 * 1024 * 1024); // 16MB Flash
  
  // Frame Buffer (64x32 RGBA)
  public frameBuffer = new Uint8Array(64 * 32 * 4);
  
  public isRunning = false;
  public hal: any = null;
  private loadedSegments: { start: number; end: number; data: Uint8Array }[] = [];
  
  // Diagnostic metrics
  public instructionsExecuted = 0;
  public lastStatTime = 0;
  public lastPC = 0;
  public trace: string[] = [];
  private readonly TRACE_SIZE = 100;
  private nullSlideCount = 0;
  private unknownSkipCount = 0;
  private readonly UNKNOWN_SKIP_LIMIT = 0; // Disable automatic skipping to ensure sync

  constructor() {
    this.rom.fill(0x00);
    // Initialize black frame buffer
    this.frameBuffer.fill(0);
    for (let i = 3; i < this.frameBuffer.length; i += 4) {
      this.frameBuffer[i] = 255; // Alpha channel
    }
  }

  // Maps logical register (a0-a15) to physical index (0-63)
  private getPhysIndex(r: number): number {
    return (this.windowBase * 4 + r) % 64;
  }

  public getA(r: number): number {
    return this.physRegs[this.getPhysIndex(r & 15)] >>> 0;
  }

  public setA(r: number, val: number) {
    this.physRegs[this.getPhysIndex(r & 15)] = val >>> 0;
  }

  public dumpRegisters(): string {
     let out = "Registers:\n";
     for (let i = 0; i < 16; i++) {
        out += `  a${i.toString().padEnd(2)}: 0x${this.getA(i).toString(16).padStart(8, '0')}${i % 4 === 3 ? '\n' : ''}`;
     }
     out += `  SAR: 0x${this.sar.toString(16)}  WB: ${this.windowBase}  WS: 0x${this.windowStart.toString(16)}\n`;
     return out;
  }

  public read8(addr: number): number {
    const res = this.resolveAddress(addr);
    if (!res) return 0;
    return res.buffer[res.offset];
  }

  private resolveAddress(addr: number): { buffer: Uint8Array; offset: number } | null {
    addr >>>= 0;
    // Map a reserved, emulator-only address range into the frame buffer so
    // firmware (or tests) can write pixel data directly to 0x3FF0_0000.
    // Size = 64 * 32 * 4 (RGBA)
    const FB_BASE = 0x3FF00000 >>> 0;
    if (addr >= FB_BASE && addr < (FB_BASE + this.frameBuffer.length)) {
      return { buffer: this.frameBuffer, offset: addr - FB_BASE };
    }
    for (let i = this.loadedSegments.length - 1; i >= 0; i--) {
      const seg = this.loadedSegments[i];
      if (addr >= seg.start && addr < seg.end) {
        return { buffer: seg.data, offset: addr - seg.start };
      }
    }
    if (addr >= 0x40000000 && addr <= 0x4007FFFF) return { buffer: this.rom, offset: addr - 0x40000000 };
    if (addr >= 0x3FC00000 && addr <= 0x3FCFFFFF) return { buffer: this.sram, offset: addr - 0x3FC00000 };
    if (addr >= 0x40370000 && addr <= 0x403DFFFF) return { buffer: this.sram, offset: addr - 0x40370000 + 0x200000 };
    if (addr >= 0x42000000 && addr <= 0x42FFFFFF) return { buffer: this.flash, offset: addr - 0x42000000 };
    if (addr >= 0x3C000000 && addr <= 0x3CFFFFFF) return { buffer: this.flash, offset: addr - 0x3C000000 };
    return null;
  }

  loadSegments(segments: { loadAddr: number; data: Uint8Array }[], append: boolean = false) {
    const newSegs = segments.map(s => ({ start: s.loadAddr, end: s.loadAddr + s.data.length, data: s.data }));
    if (append) {
      this.loadedSegments.push(...newSegs);
    } else {
      this.loadedSegments = newSegs;
    }
    
    for (const seg of segments) {
        if (seg.loadAddr >= 0x42000000 && seg.loadAddr < 0x42FFFFFF) {
            this.flash.set(seg.data, seg.loadAddr - 0x42000000);
        } else if (seg.loadAddr >= 0x3C000000 && seg.loadAddr < 0x3CFFFFFF) {
            this.flash.set(seg.data, seg.loadAddr - 0x3C000000);
        } else if (seg.loadAddr >= 0x3FC00000 && seg.loadAddr < 0x3FCFFFFF) {
            this.sram.set(seg.data, seg.loadAddr - 0x3FC00000);
        } else if (seg.loadAddr >= 0x40370000 && seg.loadAddr < 0x403DFFFF) {
            this.sram.set(seg.data, seg.loadAddr - 0x40370000 + 0x200000);
        }
    }
  }

  public reset(entryPoint: number) {
    this.pc = entryPoint;
    this.physRegs.fill(0);
    this.windowBase = 0;
    this.windowStart = 1;
    this.sar = 0;
    this.ps = 0;
    this.isRunning = false;
    this.trace = [];
    this.setA(1, 0xFFFFFFF8); // Initial SP-like alignment
  }

  private addTrace(instrPC: number, msg: string, b0?: number, b1?: number, b2?: number) {
    let hex = "";
    if (b0 !== undefined) hex = b0.toString(16).padStart(2, '0');
    if (b1 !== undefined) hex += " " + b1.toString(16).padStart(2, '0');
    if (b2 !== undefined) hex += " " + b2.toString(16).padStart(2, '0');
    this.trace.push(`0x${instrPC.toString(16).padStart(8, '0')}: [${hex.padEnd(8)}] ${msg}`);
    if (this.trace.length > this.TRACE_SIZE) this.trace.shift();
  }

  private isPCValid(addr: number): boolean {
    // ROM and IRAM/SRAM ranges for both ESP32 and ESP32-S3
    if (addr >= 0x40000000 && addr <= 0x40FFFFFF) return true; // Expanded ROM/IRAM Map
    if (addr >= 0x40370000 && addr <= 0x403DFFFF) return true; // SRAM0 (S3 IRAM)
    if (addr >= 0x42000000 && addr <= 0x42FFFFFF) return true; // External Flash (S3)
    for (const seg of this.loadedSegments) {
      if (addr >= seg.start && addr < seg.end) return true;
    }
    return false;
  }

  private getImm18(b0: number, b1: number, b2: number): number {
    const v = (b2 << 16) | (b1 << 8) | b0;
    return (v >> 6) << 14 >> 14; 
  }

  step() {
    if (!this.isRunning) return;
    const instrPC = this.pc;
    if (!this.isPCValid(instrPC)) {
       this.haltUnknown(0,0,0, `EXECUTION OUTSIDE SEGMENTS (ORPHAN JUMP)`);
       return;
    }

    if (this.pc >= 0x40000000 && this.pc <= 0x4007FFFF) {
       if (this.read8(this.pc) === 0x00) {
          const ra = this.getA(0);
          this.onLog(`[ROM] Stubbed Call at 0x${instrPC.toString(16)} -> Return to 0x${ra.toString(16)} (a2=0x${this.getA(2).toString(16)})`);
          this.windowBase = (this.windowBase - ((ra >>> 30)) + 16) % 16;
          this.pc = (ra & 0x3FFFFFFF) | (instrPC & 0xC0000000);
          return;
       }
    }

    const b0 = this.read8(this.pc);
    const b1 = this.read8(this.pc + 1);
    const b2 = this.read8(this.pc + 2);

    // ROM STUB: If we jump to an unmapped/empty area in the 0x400c... range
    // it's likely a manufacturer ROM function (like ets_printf, cache_init).
    // We log it and attempt a return (RET.N/RETW.N equivalent) to sustain execution.
    if (instrPC >= 0x40000000 && instrPC <= 0x40FFFFFF && b0 === 0 && b1 === 0 && b2 === 0) {
      const ra = this.getA(0);
      this.onLog(`[ROM STUB] Unmapped ROM call at 0x${instrPC.toString(16)} -> Stub Returning to 0x${ra.toString(16)}`);
      // Standard return logic: mask top 2 bits and use PC-relative reconstruction if needed
      this.pc = (ra & 0x3FFFFFFF) | (instrPC & 0xC0000000);
      // If it was a CALL8/12, we might need window adjustment, but for basic stub, simple jump back is a start.
      return;
    }
    
    const op0 = b0 & 0x0F;
    const is16Bit = (op0 >= 0x8); 
    const instrLen = is16Bit ? 2 : 3;

     if (!is16Bit && b0 === 0 && b1 === 0 && b2 === 0) {
       this.nullSlideCount++;
       if (this.nullSlideCount > 5) {
         // Fallback: try several candidate return addresses derived from `a0`.
         // Some firmwares store return-lowbits or use different top-bit mappings
         // so try a set of likely address reconstructions before halting.
         const ra = this.getA(0) >>> 0;
         if (ra !== 0) {
           const baseLow = ra & 0x3FFFFFFF;
           const candidates = [
             ra,
             baseLow,
             baseLow | 0x40000000,
             baseLow | 0x42000000,
             baseLow | 0x3C000000,
             baseLow | 0x3FC00000,
           ];
           let chosen: number | null = null;
           for (const c of candidates) {
             if (this.isPCValid(c)) { chosen = c; break; }
           }
           if (chosen === null) {
             // as a last-ditch try, preserve original behaviour but log candidates
             this.onLog(`[CPU] NULL SLIDE at 0x${this.pc.toString(16)} - a0=0x${ra.toString(16)} candidates=${candidates.map(x=>"0x"+x.toString(16)).join(',')}`);
             // attempt the original mapping once to see if it helps
             const mapped = (ra & 0x3FFFFFFF) | (this.pc & 0xC0000000);
             if (this.isPCValid(mapped)) {
               chosen = mapped;
             }
           }

           if (chosen !== null) {
             this.onLog(`[CPU] NULL SLIDE recovered: returning to 0x${chosen.toString(16)} (a0=0x${ra.toString(16)})`);
             this.windowBase = (this.windowBase - ((ra >>> 30)) + 16) % 16;
             this.pc = chosen >>> 0;
             this.nullSlideCount = 0;
             return;
           }
         }
         this.haltUnknown(0, 0, 0, `NULL SLIDE DETECTED`);
         return;
       }
     } else {
       this.nullSlideCount = 0;
     }

    try {
      // Reset unknown-skip counter when actively executing regular instructions
      this.unknownSkipCount = 0;
      const t_24 = (b0 >> 4) & 0x0F;
      const s_24 = (b1 & 0x0F);
      const r_24 = (b1 >> 4) & 0x0F;

      // Handle Hardware Loops
      if (this.pc === this.lend && this.lcount > 0) {
         this.lcount--;
         this.pc = this.lbeg;
         return;
      }

      switch (op0) {
        case 0x00: // op0=0: QRST Class (RRR and Patterns)
          {
            const op1 = (b0 >> 4) & 0x0F;
            if (op1 === 0) {
              const op2 = (b2 >> 4) & 0x0F;
              const op1_rrr = b2 & 0x0F; 
              if (b1 === 0x08 && b2 === 0x00) { // RETW
                const ra = this.getA(0);
                const windowCode = (ra >>> 30);
                this.windowStart &= ~(1 << this.windowBase);
                this.windowBase = (this.windowBase - windowCode + 16) % 16;
                this.pc = (ra & 0x3FFFFFFF) | (this.pc & 0xC0000000);
                this.addTrace(instrPC, `RETW (Incr=${windowCode*4})`, b0, b1, b2); return;
              }
              if (op1_rrr === 0x0) { // Arithmetic
                if (op2 === 0x0) { this.setA(r_24, (this.getA(s_24) + this.getA(t_24)) >>> 0); this.addTrace(instrPC, `ADD a${r_24}, a${s_24}, a${t_24}`, b0, b1, b2); }
                else if (op2 === 0x1) { this.setA(r_24, (this.getA(s_24) + this.getA(t_24)) >>> 0); this.addTrace(instrPC, `ADDS a${r_24}, a${s_24}, a${t_24}`, b0, b1, b2); }
                else if (op2 === 0x8) { this.setA(r_24, ((this.getA(s_24) << 1) + this.getA(t_24)) >>> 0); this.addTrace(instrPC, `ADDX2 a${r_24}, a${s_24}, a${t_24}`, b0, b1, b2); }
                else if (op2 === 0x9) { this.setA(r_24, ((this.getA(s_24) << 2) + this.getA(t_24)) >>> 0); this.addTrace(instrPC, `ADDX4 a${r_24}, a${s_24}, a${t_24}`, b0, b1, b2); }
                else if (op2 === 0xa) { this.setA(r_24, ((this.getA(s_24) << 3) + this.getA(t_24)) >>> 0); this.addTrace(instrPC, `ADDX8 a${r_24}, a${s_24}, a${t_24}`, b0, b1, b2); }
                else if (op2 === 0xc) { this.setA(r_24, (this.getA(s_24) - this.getA(t_24)) >>> 0); this.addTrace(instrPC, `SUB a${r_24}, a${s_24}, a${t_24}`, b0, b1, b2); }
              } else if (op1_rrr === 0x3) { // Logic
                if (op2 === 0x0) { this.setA(r_24, (this.getA(s_24) & this.getA(t_24)) >>> 0); this.addTrace(instrPC, `AND a${r_24}, a${s_24}, a${t_24}`, b0, b1, b2); }
                else if (op2 === 0x1) { this.setA(r_24, (this.getA(s_24) | this.getA(t_24)) >>> 0); this.addTrace(instrPC, `OR a${r_24}, a${s_24}, a${t_24}`, b0, b1, b2); }
                else if (op2 === 0x2) { this.setA(r_24, (this.getA(s_24) ^ this.getA(t_24)) >>> 0); this.addTrace(instrPC, `XOR a${r_24}, a${s_24}, a${t_24}`, b0, b1, b2); }
              } else if (op1_rrr === 0x1) { // Shift
                 if (op2 === 0x3) {
                    const sr = b1; 
                    if (sr === 3) this.sar = this.getA(s_24) & 31;
                    else if (sr === 72) this.windowBase = this.getA(s_24) % 16;
                    else if (sr === 73) this.windowStart = this.getA(s_24);
                    else if (sr === 230) this.ps = this.getA(s_24); // PS
                    else if (sr === 4) this.lbeg = this.getA(s_24);
                    else if (sr === 5) this.lend = this.getA(s_24);
                    else if (sr === 6) this.lcount = this.getA(s_24);
                    this.addTrace(instrPC, `WSR SR(${sr}), a${s_24}`, b0, b1, b2);
                 } else if (op2 === 0x2) { // RSR
                    const sr = b1;
                    let val = 0;
                    if (sr === 3) val = this.sar;
                    else if (sr === 72) val = this.windowBase;
                    else if (sr === 73) val = this.windowStart;
                    else if (sr === 230) val = this.ps;
                    else if (sr === 4) val = this.lbeg;
                    else if (sr === 5) val = this.lend;
                    else if (sr === 6) val = this.lcount;
                    this.setA(s_24, val); this.addTrace(instrPC, `RSR a${s_24}, SR(${sr})`, b0, b1, b2);
                 } else {
                    const sa = (b1 >> 4) | ((b0 & 0x10) ? 16 : 0);
                    if (op2 === 0x0) { this.setA(r_24, (this.getA(s_24) << (sa & 31)) >>> 0); this.addTrace(instrPC, `SLLI a${r_24}, a${s_24}, ${sa}`, b0, b1, b2); }
                    else if (op2 === 0x1) { this.setA(r_24, (this.getA(s_24) >>> (sa & 31))); this.addTrace(instrPC, `SRLI a${r_24}, a${s_24}, ${sa}`, b0, b1, b2); }
                    else if (op2 === 0x2) { this.setA(r_24, (this.getA(s_24) >> (sa & 31)) >>> 0); this.addTrace(instrPC, `SRAI a${r_24}, a${s_24}, ${sa}`, b0, b1, b2); }
                 }
              }
            } else {
               const op2 = (b1 >> 4) & 0x0F;
               if (op1 === 0x0 && op2 === 0x0) {
                  const op3 = b2 & 0x0F;
                  if (op3 === 0xD) { // JX
                     this.pc = this.getA(s_24); this.addTrace(instrPC, `JX a${s_24}`, b0, b1, b2); return;
                  } else if (op3 >= 0xC) { // CALLX
                     const windowCode = (op3 === 0xC ? 1 : (op3 === 0xE ? 2 : 3));
                     const raValue = (windowCode << 30) | ((this.pc + 3) & 0x3FFFFFFF);
                     const target = this.getA(s_24);
                     this.windowBase = (this.windowBase + windowCode) % 16;
                     this.windowStart |= (1 << this.windowBase);
                     this.setA(0, raValue); 
                     this.pc = target; 
                     this.addTrace(instrPC, `CALLX${windowCode*4} a${s_24}`, b0, b1, b2); return;
                  }
               }
            }
          }
          break;

        case 0x01: // L32R / CALL0 / J (24-bit)
          {
             const sub = (b0 >> 4) & 0x3;
             const imm18 = this.getImm18(b0, b1, b2);
             if (sub === 0) { // L32R
                const imm16 = (b2 << 8) | b1;
                const lptr = (((this.pc + 3) & ~3) + (0xFFFC0000 | (imm16 << 2))) >>> 0;
                this.setA(t_24, this.read32(lptr)); this.addTrace(instrPC, `L32R a${t_24}, [0x${lptr.toString(16)}]`, b0, b1, b2);
             } else if (sub === 1) { // CALL0
                const target = ((this.pc & ~3) + 4 + (imm18 << 2)) >>> 0;
                this.setA(0, this.pc + 3); this.pc = target; this.addTrace(instrPC, `CALL0 0x${target.toString(16)}`, b0, b1, b2); return;
             } else if (sub === 2) { // J (Immediate)
                const target = (this.pc + 4 + imm18) >>> 0;
                this.pc = target; this.addTrace(instrPC, `J.IMM 0x${target.toString(16)}`, b0, b1, b2); return;
             } else {
                this.haltUnknown(b0, b1, b2, `Unknown LSRC sub=${sub.toString(16)}`); return;
             }
          }
          break;

        case 0x02: // ADDI / MOVI
          if (s_24 === 0) { // MOVI
            const imm8 = (b2 << 24) >> 24; this.setA(t_24, imm8); this.addTrace(instrPC, `MOVI a${t_24}, ${imm8}`, b0, b1, b2);
          } else { // ADDI
            const imm8 = (b2 << 24) >> 24; this.setA(t_24, (this.getA(s_24) + imm8) >>> 0); this.addTrace(instrPC, `ADDI a${t_24}, a${s_24}, ${imm8}`, b0, b1, b2);
          }
          break;

        case 0x03: // Memory (RRI8)
          {
            const imm8 = b2;
            const addr = (this.getA(s_24) + (imm8 << (r_24 === 0x8 ? 2 : (r_24 === 0x0 || r_24 === 0x4 ? 1 : 0)))) >>> 0;
            if (r_24 === 0x0) { this.setA(t_24, this.read16(addr)); this.addTrace(instrPC, `L16UI a${t_24}, a${s_24}, ${imm8 << 1}`, b0, b1, b2); }
            else if (r_24 === 0x1) { let val = this.read16(addr); if (val & 0x8000) val |= 0xFFFF0000; this.setA(t_24, val); this.addTrace(instrPC, `L16SI a${t_24}, a${s_24}, ${imm8 << 1}`, b0, b1, b2); }
            else if (r_24 === 0x2) { this.setA(t_24, this.read8(addr)); this.addTrace(instrPC, `L8UI a${t_24}, a${s_24}, ${imm8}`, b0, b1, b2); }
            else if (r_24 === 0x4) { this.write16(addr, this.getA(t_24)); this.addTrace(instrPC, `S16I a${t_24}, a${s_24}, ${imm8 << 1}`, b0, b1, b2); }
            else if (r_24 === 0x6) { this.write8(addr, this.getA(t_24)); this.addTrace(instrPC, `S8I a${t_24}, a${s_24}, ${imm8}`, b0, b1, b2); }
            else if (r_24 === 0x8) { this.setA(t_24, this.read32(addr)); this.addTrace(instrPC, `L32I a${t_24}, a${s_24}, ${imm8 << 2}`, b0, b1, b2); }
            else if (r_24 === 0xC) { this.write32(addr, this.getA(t_24)); this.addTrace(instrPC, `S32I a${t_24}, a${s_24}, ${imm8 << 2}`, b0, b1, b2); }
          }
          break;

        case 0x04: // EXTUI / LOOP
          {
            const t = (b0 >> 4) & 0x0F;
            const s = b1 & 0x0F;
            const op1 = (b1 >> 4) & 0x0F;
            
            if (op1 >= 0x08 && op1 <= 0x0A) { // LOOP class (depending on variant)
               const imm8 = b2;
               const lendVal = (instrPC + 4 + imm8) >>> 0;
               this.lbeg = (instrPC + 4) >>> 0;
               this.lend = lendVal;
               this.lcount = (this.getA(s) - 1) >>> 0;
               if (op1 === 0x08) this.addTrace(instrPC, `LOOP a${s}, 0x${lendVal.toString(16)}`, b0, b1, b2);
               else if (op1 === 0x09) this.addTrace(instrPC, `LOOPNEZ a${s}, 0x${lendVal.toString(16)}`, b0, b1, b2);
               else this.addTrace(instrPC, `LOOPGTZ a${s}, 0x${lendVal.toString(16)}`, b0, b1, b2);
            } else if (op1 <= 0x03) { // EXTUI class
               // mask: bits 20-23 (4 bits) + 1 -> 1-16
               // shift: bits 16-19 (4 bits) | (bit 12 << 4) -> 0-31
               const shift = (b2 & 0x0F) | ((b1 & 0x10) ? 16 : 0);
               const mask = ((b2 >> 4) & 0x0F) + 1;
               this.setA(t, (this.getA(s) >>> shift) & ((1 << mask) - 1));
               this.addTrace(instrPC, `EXTUI a${t}, a${s}, ${shift}, ${mask}`, b0, b1, b2);
            } else {
               // If op1=0xF (as seen in logs), it might be a literal jump or undocumented opcode
               this.addTrace(instrPC, `RAW_OP04_OP1_${op1.toString(16)} a${t}, a${s}`, b0, b1, b2);
            }
          }
          break;

        case 0x05: // CALLx (Immediate)
          {
            const imm18 = this.getImm18(b0, b1, b2);
            const target = ((this.pc & ~3) + 4 + (imm18 << 2)) >>> 0;
            const windowCode = (b0 >> 4) & 0x3;
            const raValue = (windowCode << 30) | ((this.pc + 3) & 0x3FFFFFFF);
            this.windowBase = (this.windowBase + windowCode) % 16;
            this.windowStart |= (1 << this.windowBase);
            this.setA(0, raValue);
            this.pc = target; this.addTrace(instrPC, `CALL${windowCode * 4} 0x${target.toString(16)}`, b0, b1, b2); return;
          }

        case 0x06: // ENTRY / J
          if (b0 === 0x36) {
             const imm12 = (b1 >> 4) | (b2 << 4);
             const stackAdj = imm12 << 3;
             // ENTRY typically follows a CALL; it ensures the window is marked and adjusts SP.
             // callee's a1 is usually set to caller's a1 - stackAdj.
             this.windowStart |= (1 << this.windowBase);
             this.setA(1, this.getA(1) - stackAdj); 
             this.addTrace(instrPC, `ENTRY a1, ${stackAdj}`, b0, b1, b2);
          } else {
             const imm18 = this.getImm18(b0, b1, b2);
             const target = (this.pc + 4 + imm18) >>> 0;
             this.pc = target; this.addTrace(instrPC, `J 0x${target.toString(16)}`, b0, b1, b2); return;
          }
          break;

        case 0x07: // BRANCH
          {
            const cond = (b1 >> 4) & 0xF;
            const imm8 = (b2 << 24) >> 24;
            const target = (this.pc + 4 + imm8) >>> 0;
            let taken = false;
            const valS = this.getA(s_24); const valT = this.getA(t_24);
            if (cond === 0x0 || cond === 0x1) taken = (valS === valT);
            else if (cond === 0x8) taken = ((valS & valT) === 0); // BNONE
            else if (cond === 0x9) taken = (valS !== valT);
            else if (cond === 0xa) taken = ((valS & valT) !== 0); // BANY
            else if (cond === 0x2) taken = (valS|0) < (valT|0);
            else if (cond === 0x3) taken = (valS>>>0) < (valT>>>0);
            else if (cond === 0x6) taken = (valS|0) >= (valT|0);
            else if (cond === 0x7) taken = (valS>>>0) >= (valT>>>0);
            else if (cond === 0xC) taken = (this.getA(s_24) & (1 << (b1 >> 4))) === 0; // BBCI
            else if (cond === 0xD) taken = (this.getA(s_24) & (1 << (b1 >> 4))) !== 0; // BBSI
            
            if (taken) { this.pc = target; this.addTrace(instrPC, `BRANCH -> 0x${target.toString(16)}`, b0, b1, b2); return; }
          }
          break;

        case 0x08: // L32I.N
          {
            const t = (b0 >> 4) & 0xF; const s = b1 & 0xF; const imm4 = b1 >> 4;
            const addr = (this.getA(s) + (imm4 << 2)) >>> 0;
            this.setA(t, this.read32(addr)); this.addTrace(instrPC, `L32I.N a${t}, [a${s} + ${imm4<<2}]`, b0, b1);
          }
          break;
        case 0x09: // S32I.N
          {
            const t = (b0 >> 4) & 0xF; const s = b1 & 0xF; const imm4 = b1 >> 4;
            const addr = (this.getA(s) + (imm4 << 2)) >>> 0;
            this.write32(addr, this.getA(t)); this.addTrace(instrPC, `S32I.N a${t}, [a${s} + ${imm4<<2}]`, b0, b1);
          }
          break;
        case 0x0A: // ADD.N / MOV.N
          {
            const t = (b0 >> 4) & 0xF; const s = b1 & 0xF;
            if ((b1 >> 4) === 0) { this.setA(t, this.getA(s)); this.addTrace(instrPC, `MOV.N a${t}, a${s}`, b0, b1); }
            else { this.setA(t, (this.getA(t) + this.getA(s)) >>> 0); this.addTrace(instrPC, `ADD.N a${t}, a${s}`, b0, b1); }
          }
          break;
        case 0x0B: // L32I.N (stack)
          {
             const t = (b0 >> 4) & 0xF;
             const imm8 = b1;
             const addr = (this.getA(1) + (imm8 << 2)) >>> 0;
             this.setA(t, this.read32(addr));
             this.addTrace(instrPC, `L32I.N a${t}, [a1 + ${imm8 << 2}]`, b0, b1);
          }
          break;
        case 0x0C: // ADDI.N
          {
            const t = (b0 >> 4) & 0xF; const s = b1 & 0xF;
            const imm4 = b1 >> 4; const imm = (imm4 === 0) ? -1 : imm4;
            this.setA(t, (this.getA(s) + imm) >>> 0); this.addTrace(instrPC, `ADDI.N a${t}, a${s}, ${imm}`, b0, b1);
          }
          break;
        case 0x0D: // Control (Narrow) / RETW.N / RET.N / BREAK.N
          {
            const s = (b0 >> 4) & 0xF;
            if (s === 0) { // RET.N
              const ra = this.getA(0);
              this.pc = (ra & 0x3FFFFFFF) | (instrPC & 0xC0000000);
              this.addTrace(instrPC, `RET.N`, b0, b1); return;
            } else if (s === 1) { // RETW.N
              const ra = this.getA(0);
              const windowCode = (ra >>> 30);
              this.windowStart &= ~(1 << this.windowBase);
              this.windowBase = (this.windowBase - windowCode + 16) % 16;
              this.pc = (ra & 0x3FFFFFFF) | (instrPC & 0xC0000000);
              this.addTrace(instrPC, `RETW.N (Incr=${windowCode*4})`, b0, b1); return;
            } else {
              this.haltUnknown(b0, b1, 0, `Unknown Narrow op0=D s=${s.toString(16)}`); return;
            }
          }
          break;
        case 0x0E: // MOVI.N
          {
             const t = (b0 >> 4) & 0xF;
             const imm = (b1 & 0x7F); 
             this.setA(t, imm); this.addTrace(instrPC, `MOVI.N a${t}, ${imm}`, b0, b1);
          }
          break;
        case 0x0F: // Density 0xF / NOP.N / ILL.N
          {
            const s = (b0 >> 4) & 0xF;
            if (s === 2) { // NOP.N
              this.addTrace(instrPC, `NOP.N`, b0, b1);
            } else if (s === 3) { // BREAK.N (alternative mapping)
              this.haltUnknown(b0, b1, 0, `BREAK.N (0xF) hit`); return;
            } else if (s === 0) { // ILL.N
              this.haltUnknown(b0, b1, 0, `Illegal Instruction (ILL.N)`); return;
            } else {
              // Generic skip for unknown 0xF opcodes if they aren't critical
              this.addTrace(instrPC, `BYPASS_0xF_${s}`, b0, b1);
            }
          }
          break;

        default: this.haltUnknown(b0, b1, b2); return;
      }
      this.pc = (this.pc + instrLen) >>> 0;
    } catch (e) {
      this.isRunning = false;
      this.onLog(`[CPU] INTERPRETER ERROR: ${e}\nTrace:\n${this.trace.join('\n')}`);
    }
  }

  private haltUnknown(b0: number, b1: number, b2: number, reason?: string) {
    const msg = reason || `Unknown Opcode 0x${b0.toString(16)} 0x${b1.toString(16)} 0x${b2.toString(16)}`;
    // If this is an unknown-opcode halt, attempt a limited skip to let
    // firmware continue (useful for partially-implemented instruction sets).
    if (msg.includes('Unknown Opcode')) {
      if (this.unknownSkipCount < this.UNKNOWN_SKIP_LIMIT) {
        this.unknownSkipCount++;
        const is16Bit = ((b0 & 0x0F) >= 0x8);
        const instrLen = is16Bit ? 2 : 3;
        this.onLog(`[CPU] Unknown opcode at 0x${this.pc.toString(16)} - skipping ${instrLen} bytes (attempt ${this.unknownSkipCount})`);
        this.pc = (this.pc + instrLen) >>> 0;
        return;
      }
    }

    this.isRunning = false;
    this.onLog(`[CPU] STRICT HALT: ${msg} at 0x${this.pc.toString(16)}`);
    this.onLog(this.dumpRegisters());
    this.onLog(`[CPU] Trace:\n${this.trace.join('\n')}`);

    // Dump memory around PC to help debug NULL SLIDE / missing segments
    try {
      const before = 32;
      const after = 96;
      const startAddr = this.pc >= before ? this.pc - before : 0;
      const endAddr = this.pc + after;
      const lines: string[] = [];
      for (let addr = startAddr; addr <= endAddr && lines.length < 512; addr++) {
        const a = addr >>> 0;
        const b = this.read8(a) >>> 0;
        lines.push(`0x${a.toString(16).padStart(8, '0')}: ${b.toString(16).padStart(2, '0')}`);
      }
      this.onLog(`[CPU] Memory around PC:\n${lines.join('\n')}`);
    } catch (e) {
      this.onLog(`[CPU] Memory dump failed: ${e}`);
    }

    try {
      const segs = this.loadedSegments.map(s => `0x${s.start.toString(16)}-0x${(s.end - 1).toString(16)}`);
      this.onLog(`[CPU] Loaded segments: ${segs.join(', ')}`);
    } catch (e) {
      // ignore
    }
  }

  private read16(addr: number): number { return (this.read8(addr) | (this.read8(addr + 1) << 8)) >>> 0; }
  private write16(addr: number, val: number) { this.write8(addr, val & 0xFF); this.write8(addr + 1, (val >> 8) & 0xFF); }
  private write8(addr: number, val: number) {
    const res = this.resolveAddress(addr);
    if (res) {
      res.buffer[res.offset] = val & 0xFF;
      if (res.buffer === this.frameBuffer) this.onDisplayUpdate(this.frameBuffer);
    }
  }
  private read32(addr: number): number {
    addr >>>= 0; if (this.hal) { const v = this.hal.handleRead(addr); if (v !== null) return v; }
    return (this.read8(addr) | (this.read8(addr+1) << 8) | (this.read8(addr+2) << 16) | (this.read8(addr+3) << 24)) >>> 0;
  }
  private write32(addr: number, val: number) {
    addr >>>= 0; if (this.hal && this.hal.handleWrite(addr, val)) return;
    const res = this.resolveAddress(addr);
    if (res && res.offset + 4 <= res.buffer.length) {
      res.buffer[res.offset] = val & 0xFF; res.buffer[res.offset+1] = (val >> 8) & 0xFF;
      res.buffer[res.offset+2] = (val >> 16) & 0xFF; res.buffer[res.offset+3] = (val >> 24) & 0xFF;
      if (res.buffer === this.frameBuffer) this.onDisplayUpdate(this.frameBuffer);
    }
  }

  public onLog: (msg: string) => void = () => {};
  public onDisplayUpdate: (buffer: Uint8Array) => void = () => {};

  start() { 
    this.isRunning = true; 
    this.instructionsExecuted = 0; 
    this.lastStatTime = Date.now(); 
    this.runLoop(); 
  }

  stop() {
    this.isRunning = false;
  }

  private runLoop() {
    if (!this.isRunning) return;
    for (let i = 0; i < 50000; i++) { if (!this.isRunning) break; this.step(); this.instructionsExecuted++; }
    if (this.isRunning) setTimeout(() => this.runLoop(), 0);
  }
}
