import { BinaryParser } from './binary-parser.js';
import { XtensaCPU } from './cpu.js';
import { ESP32HAL } from './hal.js';

export class EmulatorEngine {
  private cpu: XtensaCPU;
  private hal: ESP32HAL;
  private displayCallback: ((buffer: Uint8Array) => void) | null = null;
  private frameUpdateInterval: ReturnType<typeof setInterval> | null = null;
  private overlayInterval: ReturnType<typeof setInterval> | null = null;
  private overlayState = false;

  constructor() {
    this.cpu = new XtensaCPU();
    this.hal = new ESP32HAL((msg: string) => {
      this.cpu.onLog(msg);
    });
    this.cpu.hal = this.hal;
  }

  private bootloaderLoaded = false;

  async loadBinary(buffer: ArrayBuffer, fileName: string, onLog: (m: string) => void) {
    try {
      onLog(`[ENGINE] Binary received: ${fileName}, ${buffer.byteLength} bytes`);
      const image = BinaryParser.parse(buffer, fileName, onLog);
      
      // Load segments into CPU memory (append = true)
      this.cpu.loadSegments(image.segments, true);
      
      // Heuristic for entry point: Bootloader always takes precedence if just loaded.
      // If it's the app (firmware.bin) and no bootloader is present, use app entry.
      if (fileName.includes('boot')) {
        this.cpu.pc = image.entryAddr;
        this.bootloaderLoaded = true;
        onLog(`[ENGINE] Bootloader detected. Entry set to 0x${image.entryAddr.toString(16)}`);
      } else if (!this.bootloaderLoaded && (fileName.includes('firmware') || fileName.includes('app'))) {
        this.cpu.pc = image.entryAddr;
        onLog(`[ENGINE] App detected. Entry set to 0x${image.entryAddr.toString(16)}`);
      }
      
      return true;
    } catch (e: any) {
      onLog(`[ENGINE] FATAL ERROR during ${fileName} load: ${e.message}`);
      console.error(e);
      return false;
    }
  }

  start(onLog: (m: string) => void, onDisplay: (b: Uint8Array) => void) {
    this.cpu.onLog = onLog;
    this.cpu.onDisplayUpdate = onDisplay;
    this.displayCallback = onDisplay;
    
    // Update frame buffer every ~33ms (30 FPS)
    this.frameUpdateInterval = setInterval(() => {
      if (this.displayCallback) {
        this.displayCallback(this.cpu.frameBuffer);
      }
    }, 33);

    // Overlay heartbeat: draw a small blinking box so UI shows activity
    this.overlayState = false;
    this.overlayInterval = setInterval(() => {
      try {
        const buf = this.cpu.frameBuffer;
        const w = 64, h = 32;
        const boxW = 8, boxH = 8;
        const startX = Math.max(0, Math.floor((w - boxW) / 2));
        const startY = Math.max(0, Math.floor((h - boxH) / 2));
        if (!this.overlayState) {
          // draw green box
          for (let y = 0; y < boxH; y++) {
            for (let x = 0; x < boxW; x++) {
              const idx = ((startY + y) * w + (startX + x)) * 4;
              buf[idx + 0] = 0;     // R
              buf[idx + 1] = 220;   // G
              buf[idx + 2] = 0;     // B
              buf[idx + 3] = 255;   // A
            }
          }
        } else {
          // clear box to black
          for (let y = 0; y < boxH; y++) {
            for (let x = 0; x < boxW; x++) {
              const idx = ((startY + y) * w + (startX + x)) * 4;
              buf[idx + 0] = 0;
              buf[idx + 1] = 0;
              buf[idx + 2] = 0;
              buf[idx + 3] = 255;
            }
          }
        }
        this.overlayState = !this.overlayState;
      } catch (e) {
        // ignore overlay errors
      }
    }, 500);
    
    this.cpu.start();
  }

  stop() {
    if (this.frameUpdateInterval) {
      clearInterval(this.frameUpdateInterval);
      this.frameUpdateInterval = null;
    }
    if (this.overlayInterval) {
      clearInterval(this.overlayInterval);
      this.overlayInterval = null;
    }
    this.cpu.stop();
  }
}
