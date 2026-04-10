import * as path from 'path';
import * as fs from 'fs';
import { fileURLToPath } from 'url';
import { XtensaCPU } from './core/cpu.js';
import { ESP32HAL } from './core/hal.js';
import { BinaryParser } from './core/binary-parser.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

async function runInterpreter() {
  const workspaceDir = process.cwd();
  const siblingDir = path.resolve(workspaceDir, '..');
  
  // Refined search paths prioritizing the S3 target
  const potentialPaths = [
    path.join(workspaceDir, '.pio', 'build', 'adafruit_matrixportal_esp32s3'),
    path.join(siblingDir, 'enhanced-ToasterFirmware', '.pio', 'build', 'adafruit_matrixportal_esp32s3'),
    path.join(siblingDir, 'enhanced-ToasterFirmware', '.pio', 'build', 'esp32dev'),
    path.join(workspaceDir, '.pio', 'build', 'esp32dev'),
  ];

  let baseDir = '';
  for (const p of potentialPaths) {
    if (fs.existsSync(p) && fs.existsSync(path.join(p, 'firmware.bin'))) {
      baseDir = p;
      console.log(`[MAIN] Found valid binary directory: ${baseDir}`);
      break;
    }
  }

  if (!baseDir) {
    console.error('[MAIN] ERROR: Could not find valid ESP32 binaries. Please build the project first.');
    process.exit(1);
  }

  const cpu = new XtensaCPU();
  const hal = new ESP32HAL((msg) => cpu.onLog(msg));
  cpu.hal = hal;

  // Loading order: firmware first, then overlay with critical boot code
  const filesToLoad = ['firmware.bin', 'partitions.bin', 'bootloader.bin'];
  
  for (const fileName of filesToLoad) {
    const fullPath = path.join(baseDir, fileName);
    if (fs.existsSync(fullPath)) {
      console.log(`[MAIN] Loading ${fileName}...`);
      const buffer = fs.readFileSync(fullPath).buffer;
      const image = BinaryParser.parse(buffer, fileName, (m) => console.log(m));
      cpu.loadSegments(image.segments, true);
      
      // Heuristic: prioritize bootloader entry point
      if (fileName.includes('boot')) {
        cpu.pc = image.entryAddr;
      } else if (!cpu.pc && fileName.includes('firmware')) {
        cpu.pc = image.entryAddr;
      }
    }
  }

  if (!cpu.pc) {
    console.error('[MAIN] ERROR: No entry point identified.');
    process.exit(1);
  }

  console.log(`[MAIN] Simulation prepared. PC: 0x${cpu.pc.toString(16)}`);
  console.log("[MAIN] Starting interpretation (Max 5M steps / 15s Watchdog)...");
  
  cpu.isRunning = true;
  let steps = 0;
  const MAX_STEPS = 5000000;
  const recentTrace: string[] = [];
  const startTime = Date.now();
  const WATCHDOG_MS = 15000;

  // Audit logging setup
  cpu.onLog = (msg) => {
    if (msg.startsWith('[CPU]')) {
       recentTrace.push(`[LOG] ${msg}`);
    } else {
       console.log(msg);
    }
  };

  while (cpu.isRunning && steps < MAX_STEPS) {
    const instrPC = cpu.pc;
    cpu.step();
    steps++;

    if (steps % 10000 === 0 && (Date.now() - startTime > WATCHDOG_MS)) {
      console.log(`\n[MAIN] WATCHDOG TIMEOUT (${WATCHDOG_MS}ms) reached.`);
      cpu.isRunning = false;
    }

    if (steps % 100000 === 0) {
      process.stdout.write(".");
    }
  }

  console.log(`\n[MAIN] Simulation End at step ${steps}.`);
  
  // Write final audit report
  const auditContent = [
    "============================================================",
    "CPU INTERPRETATION AUDIT REPORT",
    "============================================================",
    `Simulation Result: ${steps < MAX_STEPS ? 'COMPLETED/HALTED' : 'MAX_STEPS REACHED'}`,
    `Total Steps: ${steps}`,
    `Final PC: 0x${cpu.pc.toString(16)}`,
    `Final WindowBase: ${cpu.windowBase}`,
    "",
    "REGISTER DUMP:",
    "------------------------------------------------------------",
    cpu.dumpRegisters(),
    "",
    "EXECUTION LOGS:",
    "------------------------------------------------------------",
    ...recentTrace,
    "------------------------------------------------------------"
  ].join('\n');

  fs.writeFileSync('interpretation_audit.txt', auditContent);
  console.log("[MAIN] Audit report saved to interpretation_audit.txt");
}

runInterpreter().catch(err => {
  console.error('[MAIN] FATAL ERROR:', err);
  process.exit(1);
});
