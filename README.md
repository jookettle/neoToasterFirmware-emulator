# NeoToaster Firmware Interpreter

A specialized Node.js interpretation tool designed for emulating and debugging ESP32-S3 (Xtensa LX7) firmware for the NeoToaster project.

## Features

- **Xtensa LX7 Core**: Supports Windowed Register ABI (`ENTRY`, `CALLx`, `RETW.N`).
- **Binary Overlay**: Correctly handles multi-segment ESP32 images, allowing bootloader, partitions, and firmware to be loaded and resolved with appropriate priority.
- **High-Speed Simulation**: Optimized Node.js execution loop with instruction logging and watchdog protection.
- **Audit Reporting**: Generates detailed reports (`interpretation_audit.txt`) including register dumps and instruction traces.

## Getting Started

### Prerequisites

- Node.js (v20+)
- TypeScript (v6+)
- ESP32-S3 Binaries (compiled via PlatformIO)

### Installation

```bash
npm install
```

### Build

```bash
npm run build
```

### Run Simulation

The interpreter automatically searches for binaries in common PlatformIO build directories:

```bash
npm run start
```

## Project Structure

- `src/core/`: The heart of the emulator (CPU, HAL, Binary Parser, Engine).
- `src/main.ts`: CLI entry point and simulation controller.
- `dist/`: Compiled JavaScript output.
- `docs/`: Hardware and installation documentation.

## License

GPLv3
